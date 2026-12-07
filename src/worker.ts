// The plugin's worker: owns the API keys, the network, the cache and the alerts. The panel only
// asks it for finished reports (src/protocol.ts) and never sees a key.
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentsView, BannerColor, BannerStyle, DayRow, DeepSeekView, KeyInfo, Measure, Range, Report, Settings, Status } from './protocol'
import { OpenRouterError, createClient, getActivity, getCredits, getKeyActivity, getKeyMeta, listKeys } from './core/openrouter'
import { buildReport, keyMayHaveRecentActivity, normalizeActivity, normalizeKeys, todaySpend } from './core/report'
import { addSnapshot, mergeDays, pruneRows, type Snapshot } from './core/history'
import { addSnapshots, addToDays, balanceHistory, burnPerDay, daysFromSnapshots, dsStats, spentSince, describeDeepSeekError, getBalance, maskKey, DeepSeekError, type DeepSeekAccount, type DeepSeekSnapshot, type DsDays } from './core/deepseek'
import { reportCsv } from './core/csv'
import { fetchClaudeLimits } from './node/claude-limits'
import { fetchGoUsage, goWindows, type GoUsage } from './core/opencode-go'
import type { ClaudeLimits } from './core/claude-limits'
import { AGENT_KINDS, agentView, emptyState, forgetAgent, packState, unpackState, type AgentKind, type AgentState } from './core/agents'
import { agentRoots, presentKinds, scanAgents } from './node/agent-scan'

const MGMT_KEY = 'mgmtKey'
const KEY_LABEL = 'keyLabel'
const DS_KEY = 'deepseekKey'
const GO_KEY = 'opencodeGoKey'
/** Storage for the optional DeepSeek account; all of it goes when its key is removed. */
const DS_STORE = ['dsLabel', 'dsCache', 'dsSnapshots', 'dsMeta', 'dsDays']

interface Cache {
  credits: { totalCredits: number; totalUsage: number } | null
  keys: KeyInfo[]
}
interface Meta {
  lastRefreshAt: number | null
  lastError: string | null
  errorSince: number | null
  /** The last refresh failed because OpenRouter rejected the key (revoked, wrong kind). */
  authFailed?: boolean
}
interface Alerts {
  lowFired: boolean
  budgetFiredDate: string | null
  monthlyFiredMonth?: string | null
  /** The DeepSeek balance is below the low-balance alert, or used up; re-armed once it is back above. */
  dsLowFired?: boolean
}

type RefreshResult = { ok: true } | { ok: false; error: string }

const EMPTY_CACHE: Cache = { credits: null, keys: [] }
const EMPTY_META: Meta = { lastRefreshAt: null, lastError: null, errorSince: null }
const EMPTY_ALERTS: Alerts = { lowFired: false, budgetFiredDate: null, monthlyFiredMonth: null }

const DEFAULT_SETTINGS: Settings = {
  refreshMinutes: 5,
  lowBalanceUsd: 5,
  dailyBudgetUsd: 0,
  monthlyBudgetUsd: 0,
  notifications: true,
  statusBar: true,
  includeByok: true,
  bannerStyle: 'quiet',
  bannerColor: 'purple',
  bannerVivid: false,
  claudeUsage: true,
  codexUsage: true,
  opencodeUsage: true,
  ompUsage: true,
}

const BANNER_COLORS: readonly BannerColor[] = ['purple', 'gold', 'teal', 'rose', 'graphite']
const BANNER_STYLES: readonly BannerStyle[] = ['quiet', 'coloured']

// Plain-English reasons for the failures a person can actually act on.
function describeError(e: unknown): string {
  if (!(e instanceof OpenRouterError)) return 'Something went wrong talking to OpenRouter.'
  switch (e.code) {
    case 'unauthorized':
      return 'OpenRouter rejected this key. It may be mistyped or revoked.'
    case 'forbidden':
      return "This key isn't allowed to read account data. Use a management key."
    case 'rate_limited':
      return 'OpenRouter is rate limiting requests. Try again in a minute.'
    case 'server':
      return 'OpenRouter had a problem on its side. Try again shortly.'
    case 'network':
      return "Can't reach OpenRouter. Check your internet connection."
    default:
      return 'OpenRouter sent an unexpected response.'
  }
}

const isAuthProblem = (e: unknown): boolean => e instanceof OpenRouterError && (e.code === 'unauthorized' || e.code === 'forbidden')

const clampNumber = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback

const usd = (n: number): string => `$${n.toFixed(2)}`
const utcDay = (t: number): string => new Date(t).toISOString().slice(0, 10)

export default function activate(orca: OrcaWorkerApi): void {
  // Background work nobody awaits: a rejection here would crash the worker, so log it instead.
  const detach = (p: Promise<unknown>): void => {
    p.catch((e) => orca.log(`background task failed: ${e instanceof Error ? e.message : 'error'}`))
  }

  let timer: ReturnType<typeof setInterval> | null = null

  async function load<T>(key: string, empty: T): Promise<T> {
    const value = await orca.storage.get(key)
    return value == null ? empty : (value as T)
  }

  async function status(): Promise<Status> {
    const meta = await load<Meta>('meta', EMPTY_META)
    const accounts = { openrouter: (await orca.secrets.get(MGMT_KEY)) !== null, deepseek: (await orca.secrets.get(DS_KEY)) !== null }
    return {
      configured: accounts.openrouter || accounts.deepseek,
      accounts,
      keyLabel: await load<string | null>(KEY_LABEL, null),
      refreshing: refreshing !== null,
      lastRefreshAt: meta.lastRefreshAt,
      lastError: meta.lastError,
    }
  }

  async function anyAccount(): Promise<boolean> {
    return (await orca.secrets.get(MGMT_KEY)) !== null || (await orca.secrets.get(DS_KEY)) !== null
  }

  async function postStatus(): Promise<void> {
    orca.panels.post('status.changed', await status())
  }

  async function readSettings(): Promise<Settings> {
    const raw = (await orca.settings.get()) as Record<string, unknown>
    const bool = (k: keyof Settings): boolean => (typeof raw[k] === 'boolean' ? (raw[k] as boolean) : (DEFAULT_SETTINGS[k] as boolean))
    return {
      refreshMinutes: Math.round(clampNumber(raw.refreshMinutes, 1, 120, DEFAULT_SETTINGS.refreshMinutes)),
      lowBalanceUsd: clampNumber(raw.lowBalanceUsd, 0, 1_000_000, DEFAULT_SETTINGS.lowBalanceUsd),
      dailyBudgetUsd: clampNumber(raw.dailyBudgetUsd, 0, 1_000_000, DEFAULT_SETTINGS.dailyBudgetUsd),
      monthlyBudgetUsd: clampNumber(raw.monthlyBudgetUsd, 0, 1_000_000, DEFAULT_SETTINGS.monthlyBudgetUsd),
      notifications: bool('notifications'),
      statusBar: bool('statusBar'),
      includeByok: bool('includeByok'),
      bannerStyle: BANNER_STYLES.includes(raw.bannerStyle as BannerStyle) ? (raw.bannerStyle as BannerStyle) : DEFAULT_SETTINGS.bannerStyle,
      bannerColor: BANNER_COLORS.includes(raw.bannerColor as BannerColor) ? (raw.bannerColor as BannerColor) : DEFAULT_SETTINGS.bannerColor,
      bannerVivid: bool('bannerVivid'),
      claudeUsage: bool('claudeUsage'),
      codexUsage: bool('codexUsage'),
      opencodeUsage: bool('opencodeUsage'),
      ompUsage: bool('ompUsage'),
    }
  }

  async function updateStatusBar(): Promise<void> {
    const settings = await readSettings()
    if (!settings.statusBar) {
      await orca.host.call('statusBar.update', { id: 'balance', visible: false })
      return
    }
    // OpenRouter and DeepSeek are equals here: each connected account adds its line to the tooltip
    // and its dollars to today. With no account there is nothing to say, so the item hides (guide §10).
    const orKey = (await orca.secrets.get(MGMT_KEY)) !== null
    const ds = await deepSeekView()
    if (!orKey && !ds) {
      await orca.host.call('statusBar.update', { id: 'balance', visible: false })
      return
    }
    const lines: string[] = []
    let tone: 'neutral' | 'warning' | 'danger' = 'neutral'
    let spent = 0
    let known = false
    let state: 'rejected' | 'unavailable' | 'loading' | null = null
    if (orKey) {
      const cache = await load<Cache>('cache', EMPTY_CACHE)
      const meta = await load<Meta>('meta', EMPTY_META)
      if (meta.authFailed) {
        lines.push('OpenRouter: key rejected. Replace it in the fishbone API Usage panel, under Settings.')
        tone = 'danger'
        state = 'rejected'
      } else if (!cache.credits) {
        lines.push(meta.lastError ? `OpenRouter: ${meta.lastError}` : 'OpenRouter: loading…')
        if (meta.lastError) tone = 'warning'
        state = meta.lastError ? 'unavailable' : 'loading'
      } else {
        const remaining = cache.credits.totalCredits - cache.credits.totalUsage
        const today = todaySpend(cache.keys, settings.includeByok)
        const low = settings.lowBalanceUsd
        tone = low > 0 && remaining <= low / 2 ? 'danger' : low > 0 && remaining <= low ? 'warning' : 'neutral'
        lines.push(`OpenRouter: ${usd(remaining)} left · ${usd(today)} today`)
        spent += today
        known = true
      }
    }
    if (ds) {
      if (ds.authFailed) lines.push('DeepSeek: key rejected')
      for (const b of ds.balances) {
        const money = b.currency === 'USD' ? usd : (n: number) => `${n.toFixed(2)} ${b.currency}`
        const parts = [`${money(b.total)} left`]
        if (b.spentToday != null) parts.push(`about ${money(b.spentToday)} today`)
        lines.push(`DeepSeek: ${parts.join(' · ')}`)
        if (b.currency === 'USD' && b.spentToday != null) {
          spent += b.spentToday
          known = true
        }
        if (ds.available === false || (b.daysLeft != null && b.daysLeft <= 1)) tone = 'danger'
        else if (b.daysLeft != null && b.daysLeft <= 3 && tone === 'neutral') tone = 'warning'
      }
      if (ds.authFailed && tone === 'neutral') tone = 'warning'
      if (ds.authFailed && !known) state = 'rejected'
    }
    const fact = known ? `${usd(spent)} today` : state === 'rejected' ? 'key rejected' : state === 'unavailable' ? 'unavailable' : 'loading…'
    await orca.host.call('statusBar.update', {
      id: 'balance',
      text: `API Usage · ${fact}`,
      tone,
      // Orca shows tooltips on one line, so the accounts are separated rather than stacked.
      tooltip: lines.join(' | '),
      visible: true,
    })
  }

  // A failed notification is logged and treated as shown: retrying it on every poll would only spam.
  async function notify(params: { title: string; body: string }): Promise<void> {
    try {
      await orca.host.call('notifications.show', params)
    } catch (e) {
      orca.log(`notification failed: ${e instanceof Error ? e.message : 'error'}`)
    }
  }

  // One notification per threshold crossing, not one per poll.
  async function checkAlerts(): Promise<void> {
    const cache = await load<Cache>('cache', EMPTY_CACHE)
    const alerts = await load<Alerts>('alerts', EMPTY_ALERTS)
    const next = { ...alerts }
    const remaining = cache.credits ? cache.credits.totalCredits - cache.credits.totalUsage : null
    const settings = await readSettings()
    const low = settings.lowBalanceUsd
    if (remaining !== null && low > 0 && remaining < low) {
      if (!alerts.lowFired) {
        next.lowFired = true
        if (settings.notifications) await notify({
          title: 'OpenRouter credits low',
          body: `${usd(remaining)} left (alert threshold ${usd(low)}).`,
        })
      }
    } else {
      next.lowFired = false
    }
    // Budgets cover what you spend across accounts: OpenRouter's measured spend plus DeepSeek's
    // estimate from its balance, when that balance is in dollars.
    const budget = settings.dailyBudgetUsd
    const orToday = cache.credits ? todaySpend(cache.keys, settings.includeByok) : 0
    const dsToday = (await deepSeekView())?.balances.find((b) => b.currency === 'USD')?.spentToday ?? null
    const today = orToday + (dsToday ?? 0)
    const day = utcDay(Date.now())
    if (budget > 0 && today > budget && alerts.budgetFiredDate !== day) {
      next.budgetFiredDate = day
      if (settings.notifications) await notify({
        title: 'Daily API budget passed',
        body: dsToday != null && cache.credits
          ? `${usd(today)} spent today: OpenRouter ${usd(orToday)}, DeepSeek about ${usd(dsToday)} (budget ${usd(budget)}).`
          : `${usd(today)} spent today${dsToday != null ? ' on DeepSeek (estimate)' : ''} (budget ${usd(budget)}).`,
      })
    }
    // The month the same way: OpenRouter's month-to-date and projection, plus DeepSeek's estimates.
    const orMonth = settings.monthlyBudgetUsd > 0 ? await currentReport('all', 'cost') : null
    const dsUsd = settings.monthlyBudgetUsd > 0 ? (await deepSeekView())?.balances.find((b) => b.currency === 'USD') ?? null : null
    const dsMonth = dsUsd?.stats.spentMonth ?? null
    const monthToDate = (orMonth?.tiles.monthToDate ?? 0) + (dsMonth ?? 0)
    const orProj = orMonth ? orMonth.tiles.monthProjected ?? orMonth.tiles.monthToDate : 0
    const dsProj = dsUsd ? dsUsd.stats.projectedMonth ?? dsMonth ?? 0 : 0
    const projected = (orMonth?.tiles.monthProjected != null || dsUsd?.stats.projectedMonth != null) ? orProj + dsProj : null
    const overMonthly = (orMonth || dsMonth != null) && Math.max(monthToDate, projected ?? 0) > settings.monthlyBudgetUsd
    if (overMonthly) {
      const month = day.slice(0, 7)
      if (alerts.monthlyFiredMonth !== month) {
        next.monthlyFiredMonth = month
        const accounts = orMonth && dsMonth != null ? ' across OpenRouter and DeepSeek (DeepSeek is an estimate)' : dsMonth != null ? ' on DeepSeek (estimate)' : ''
        if (settings.notifications) await notify({
          title: 'Monthly API budget warning',
          body: `${usd(monthToDate)} spent this UTC month${accounts}${projected === null ? '' : `; projected ${usd(projected)}`} (budget ${usd(settings.monthlyBudgetUsd)}).`,
        })
      }
    } else next.monthlyFiredMonth = null
    if (next.lowFired !== alerts.lowFired || next.budgetFiredDate !== alerts.budgetFiredDate || next.monthlyFiredMonth !== alerts.monthlyFiredMonth) {
      await orca.storage.set('alerts', next as never)
    }
  }

  // The same low-balance threshold as OpenRouter, for a DeepSeek balance in dollars, plus "used up".
  async function checkDeepSeekAlert(): Promise<void> {
    const ds = await deepSeekView()
    if (!ds || ds.authFailed) return
    const settings = await readSettings()
    const usdBal = ds.balances.find((b) => b.currency === 'USD')
    const empty = ds.available === false
    const low = usdBal != null && settings.lowBalanceUsd > 0 && usdBal.total < settings.lowBalanceUsd
    const alerts = await load<Alerts>('alerts', EMPTY_ALERTS)
    if (empty || low) {
      if (alerts.dsLowFired) return
      await orca.storage.set('alerts', { ...alerts, dsLowFired: true } as never)
      if (settings.notifications) {
        await notify({
          title: empty ? 'DeepSeek balance used up' : 'DeepSeek balance low',
          body: empty || !usdBal ? 'Top up to keep using the API.' : `${usd(usdBal.total)} left (alert threshold ${usd(settings.lowBalanceUsd)}).`,
        })
      }
    } else if (alerts.dsLowFired) {
      await orca.storage.set('alerts', { ...alerts, dsLowFired: false } as never)
    }
  }

  // Per-key activity (for the Keys tab's 7d/30d). A key is refetched only when its usage changed or
  // the UTC day rolled over; failures keep the previous rows and never fail the refresh. Network only:
  // the caller stores the result once it knows the refresh is still current.
  async function fetchKeyRows(
    client: ReturnType<typeof createClient>,
    keys: KeyInfo[],
    now: number,
  ): Promise<{ rows: Record<string, DayRow[]>; fetched: Record<string, { usage: number; day: string }> }> {
    const day = utcDay(now)
    const rows = await load<Record<string, DayRow[]>>('keyRows', {})
    const fetched = await load<Record<string, { usage: number; day: string }>>('keyFetch', {})
    const live = new Set(keys.map((k) => k.hash))
    for (const h of Object.keys(rows)) if (!live.has(h)) delete rows[h]
    for (const h of Object.keys(fetched)) if (!live.has(h)) delete fetched[h]
    const due = keys.filter(
      (k) => keyMayHaveRecentActivity(k, now) && (fetched[k.hash]?.usage !== k.usage + (k.byokUsage ?? 0) || fetched[k.hash]?.day !== day),
    )
    for (let i = 0; i < due.length; i += 3) {
      await Promise.all(
        due.slice(i, i + 3).map(async (k) => {
          try {
            rows[k.hash] = pruneRows(mergeDays(rows[k.hash] ?? [], normalizeActivity(await getKeyActivity(client, k.hash))), now)
            fetched[k.hash] = { usage: k.usage + (k.byokUsage ?? 0), day }
          } catch (e) {
            orca.log(`key activity failed: ${e instanceof OpenRouterError ? e.code : 'error'}`)
          }
        }),
      )
    }
    return { rows, fetched }
  }

  async function currentReport(range: Range, measure: Measure, settings?: Settings): Promise<Report | null> {
    const cache = await load<Cache>('cache', EMPTY_CACHE)
    if (!cache.credits) return null
    const meta = await load<Meta>('meta', EMPTY_META)
    settings ??= await readSettings()
    const agents = await load<Record<string, string>>('keyAgents', {})
    const report = buildReport({
      rows: await load<DayRow[]>('rows', []),
      keys: cache.keys,
      keyRows: await load<Record<string, DayRow[]>>('keyRows', {}),
      credits: cache.credits,
      snapshots: await load<Snapshot[]>('snapshots', []),
      now: Date.now(),
      range,
      measure,
      includeByok: settings.includeByok,
      monthlyBudgetUsd: settings.monthlyBudgetUsd,
      stale: meta.lastError ? { since: meta.errorSince ?? Date.now(), error: meta.lastError } : null,
    })
    for (const k of report.keys) k.agent = agents[k.hash] ?? null
    return report
  }

  // Bumped whenever the key is saved or cleared. A refresh that started under an older value is
  // discarded instead of written, so a swapped or removed key never gets the old account's data back.
  let epoch = 0
  const CACHE_KEYS = ['rows', 'snapshots', 'cache', 'meta', 'keyRows', 'keyFetch', 'keyAgents']

  async function wipeCaches(): Promise<void> {
    for (const k of CACHE_KEYS) await orca.storage.delete(k)
  }

  // Reads every connected account. OpenRouter and DeepSeek are independent: either one alone is
  // enough, and one failing never stops the other from being read.
  async function doRefresh(myEpoch: number): Promise<RefreshResult> {
    const key = await orca.secrets.get(MGMT_KEY)
    if (!key) {
      if (!(await orca.secrets.get(DS_KEY))) return { ok: false as const, error: 'No account connected.' }
      try {
        await refreshDeepSeek()
        await updateStatusBar()
        await checkAlerts()
        await checkDeepSeekAlert()
      } catch (e) {
        orca.log(`post-refresh step failed: ${e instanceof Error ? e.message : 'error'}`)
      }
      const dsMeta = await load<DsMeta>('dsMeta', { error: null, authFailed: false })
      return dsMeta.error ? { ok: false as const, error: dsMeta.error } : { ok: true as const }
    }
    const meta = await load<Meta>('meta', EMPTY_META)
    const superseded = (): boolean => epoch !== myEpoch
    const changedMsg: RefreshResult = { ok: false as const, error: 'The key changed during the refresh.' }
    let outcome: RefreshResult
    try {
      const client = createClient({ key })
      // /activity without a date returns all 30 completed days in one call.
      const [credits, rawKeys, rawRows] = await Promise.all([getCredits(client), listKeys(client), getActivity(client)])
      const now = Date.now()
      const keys = normalizeKeys(rawKeys)
      const keyData = await fetchKeyRows(client, keys, now)
      if (superseded()) return changedMsg
      const rows = pruneRows(mergeDays(await load<DayRow[]>('rows', []), normalizeActivity(rawRows)), now)
      const snapshots = addSnapshot(await load<Snapshot[]>('snapshots', []), {
        t: now,
        totalUsage: credits.totalUsage,
        totalCredits: credits.totalCredits,
      })
      await orca.storage.set('rows', rows as never)
      await orca.storage.set('snapshots', snapshots as never)
      await orca.storage.set('cache', { credits, keys } as never)
      await orca.storage.set('keyRows', keyData.rows as never)
      await orca.storage.set('keyFetch', keyData.fetched as never)
      await orca.storage.set('meta', { lastRefreshAt: now, lastError: null, errorSince: null, authFailed: false } as never)
      // The key changed while we were writing: take it all back rather than leave the old account's data.
      if (superseded()) {
        await wipeCaches()
        return changedMsg
      }
      outcome = { ok: true as const }
    } catch (e) {
      const error = describeError(e)
      orca.log(`refresh failed: ${e instanceof OpenRouterError ? e.code : 'error'}`)
      if (superseded()) return changedMsg
      await orca.storage.set(
        'meta',
        { ...meta, lastError: error, errorSince: meta.errorSince ?? Date.now(), authFailed: isAuthProblem(e) } as never,
      )
      outcome = { ok: false as const, error }
    }
    // Side effects can fail (notifications, status bar) without making the refresh itself a failure.
    try {
      if (outcome.ok && (await orca.storage.get(KEY_LABEL)) == null) {
        const label = await getKeyMeta(createClient({ key })).catch(() => null)
        if (label) await orca.storage.set(KEY_LABEL, label.label as never)
      }
      await refreshDeepSeek()
      await updateStatusBar()
      await checkAlerts()
      await checkDeepSeekAlert()
    } catch (e) {
      orca.log(`post-refresh step failed: ${e instanceof Error ? e.message : 'error'}`)
    }
    return outcome
  }

  // Refreshes share one in-flight run, except after the key changed: that one waits for the old run
  // (which will discard its result) and then starts afresh.
  let refreshing: Promise<RefreshResult> | null = null
  let refreshEpoch = -1
  function refresh(): Promise<RefreshResult> {
    if (refreshing && refreshEpoch === epoch) return refreshing
    const previous = refreshing
    const startedAt = epoch
    refreshEpoch = startedAt
    const mine: Promise<RefreshResult> = (async () => {
      if (previous) await previous.catch(() => undefined)
      return doRefresh(startedAt)
    })().finally(async () => {
      if (refreshing === mine) refreshing = null
      try {
        orca.panels.post('report.changed', { at: Date.now() })
        await postStatus()
      } catch (e) {
        orca.log(`could not notify the panel: ${e instanceof Error ? e.message : 'error'}`)
      }
    })
    refreshing = mine
    detach(postStatus())
    return mine
  }

  async function reschedule(): Promise<void> {
    const minutes = (await readSettings()).refreshMinutes
    // Clear only after the await, so concurrent calls cannot each leave a timer behind.
    if (timer) clearInterval(timer)
    const handle = setInterval(() => {
      detach(anyAccount().then((any) => (any ? refresh() : undefined)))
    }, minutes * 60_000)
    // Don't hold the process open on the timer alone (the host keeps the worker alive).
    ;(handle as unknown as { unref?: () => void }).unref?.()
    timer = handle
    await rescheduleAgents(minutes)
  }

  // ---- optional Claude Code and Codex usage: read from their session files on this machine, each only when asked for ----
  const AGENT_STORE = 'agentState'
  const agentsOn = (s: Settings): AgentKind[] => AGENT_KINDS.filter((k) => s[`${k}Usage` as keyof Settings] === true)
  // One load, shared by whoever asks first: two loads in flight would each make their own state.
  let agentLoad: Promise<AgentState> | null = null
  let agentScan: Promise<void> | null = null
  let agentProgress: { done: number; total: number } | null = null
  let agentError: string | null = null
  let agentTimer: ReturnType<typeof setInterval> | null = null
  /** Set when an agent was turned on during a scan, which did not include it: read again once that one ends. */
  let agentAgain = false
  /** Why an agent could not be read at all, by agent. */
  const agentNotes: Partial<Record<AgentKind, string>> = {}
  /** Bumped when both are turned off, so a scan still running then cannot save what it read. */
  let agentEpoch = 0

  // Orca keeps a value up to 256 KB, so the state is saved in pieces: agentState says how many, agentState.0, .1, ... hold them.
  async function readAgentStore(): Promise<AgentState | null> {
    const head = (await orca.storage.get(AGENT_STORE)) as { parts?: unknown } | null
    if (!head || typeof head.parts !== 'number') return null
    const parts: string[] = []
    for (let i = 0; i < head.parts; i++) {
      const part = await orca.storage.get(`${AGENT_STORE}.${i}`)
      if (typeof part !== 'string') return null
      parts.push(part)
    }
    return unpackState(parts)
  }

  async function writeAgentStore(st: AgentState): Promise<void> {
    const before = (await orca.storage.get(AGENT_STORE)) as { parts?: unknown } | null
    const parts = packState(st)
    for (let i = 0; i < parts.length; i++) await orca.storage.set(`${AGENT_STORE}.${i}`, parts[i] as never)
    await orca.storage.set(AGENT_STORE, { parts: parts.length } as never)
    // A state that shrank leaves pieces behind.
    for (let i = parts.length; i < (typeof before?.parts === 'number' ? before.parts : 0); i++) await orca.storage.delete(`${AGENT_STORE}.${i}`)
  }

  async function clearAgentStore(): Promise<void> {
    const head = (await orca.storage.get(AGENT_STORE)) as { parts?: unknown } | null
    for (let i = 0; i < (typeof head?.parts === 'number' ? head.parts : 0); i++) await orca.storage.delete(`${AGENT_STORE}.${i}`)
    await orca.storage.delete(AGENT_STORE)
  }

  function loadAgentState(): Promise<AgentState> {
    agentLoad ??= readAgentStore().then((stored) => stored ?? emptyState())
    return agentLoad
  }

  /** Forgets whatever was read for an agent that is off. Returns whether anything went. */
  async function dropOffAgents(st: AgentState): Promise<boolean> {
    const on = agentsOn(await readSettings())
    let dropped = false
    for (const kind of AGENT_KINDS) if (!on.includes(kind) && forgetAgent(st, kind)) dropped = true
    return dropped
  }

  function runAgentScan(again = false): Promise<void> {
    if (agentScan) {
      if (again) agentAgain = true
      return agentScan
    }
    const epoch = agentEpoch
    let savedAt = 0
    const save = async (st: AgentState, force: boolean): Promise<void> => {
      if (epoch !== agentEpoch) return
      // A long first read saves now and then, not after every batch of files.
      if (!force && Date.now() - savedAt < 10_000) return
      savedAt = Date.now()
      await writeAgentStore(st)
    }
    const run = (async () => {
      const st = await loadAgentState()
      const began = Date.now()
      try {
        agentError = null
        for (const k of AGENT_KINDS) delete agentNotes[k]
        await scanAgents(st, {
          now: Date.now(),
          roots: agentRoots(),
          kinds: agentsOn(await readSettings()),
          onError: (kind, message) => { agentNotes[kind] = message },
          onProgress: async (done, total) => {
            agentProgress = { done, total }
            // An agent turned off while this runs must not be saved with what this scan read for it.
            await dropOffAgents(st)
            await save(st, false)
            orca.panels.post('agents.changed', { at: Date.now() })
          },
        })
      } catch (e) {
        agentError = 'Could not read the session files.'
        orca.log(`agent scan failed: ${e instanceof Error ? e.message : 'error'}`)
      }
      agentProgress = null
      // A long first read is worth a line in the log, so a slow one can be told from a stuck one.
      if (Date.now() - began > 5000) orca.log(`read the session files in ${Math.round((Date.now() - began) / 1000)}s`)
      await dropOffAgents(st)
      await save(st, true)
      orca.panels.post('agents.changed', { at: Date.now() })
    })().finally(() => {
      agentScan = null
      // Claude's and OpenCode's limits are asked for apart from the files, so a question waiting on the Keychain never holds up the read.
      detach(refreshClaudeLimits(false))
      detach(refreshGo(false))
      if (agentAgain) {
        agentAgain = false
        detach(runAgentScan())
      }
    })
    agentScan = run
    return run
  }

  // Claude's own limits, asked of Anthropic only while the person has said so. Held in memory: nothing about them is saved.
  let claudeReal: ClaudeLimits | null = null
  let claudeLimitsError: string | null = null
  let claudeLimitsTried = 0
  let claudeLimitsBusy: Promise<void> | null = null
  const limitsOn = (s: Settings): boolean => s.claudeUsage

  function refreshClaudeLimits(force: boolean): Promise<void> {
    if (claudeLimitsBusy) return claudeLimitsBusy
    const run = (async () => {
      if (!limitsOn(await readSettings())) return
      // Ask at most every few minutes, unless the person asked now.
      if (!force && Date.now() - claudeLimitsTried < 4 * 60_000) return
      claudeLimitsTried = Date.now()
      const r = await fetchClaudeLimits({ now: Date.now() })
      // The answer may have come after the switch was turned off.
      if (!limitsOn(await readSettings())) return
      if (r.ok) { claudeReal = r.limits; claudeLimitsError = null } else claudeLimitsError = r.error
      orca.panels.post('agents.changed', { at: Date.now() })
    })().catch(() => { claudeLimitsError = "Couldn't read Claude's limits." }).finally(() => { claudeLimitsBusy = null })
    claudeLimitsBusy = run
    return run
  }

  // OpenCode Go's limits, asked of OpenCode with the Go key the person pasted into the panel. Held in memory like Claude's.
  let goUsage: GoUsage | null = null
  let goError: string | null = null
  let goTried = 0
  let goBusy: Promise<void> | null = null

  function refreshGo(force: boolean): Promise<void> {
    if (goBusy) return goBusy
    const run = (async () => {
      const key = await orca.secrets.get(GO_KEY)
      if (!key || !(await readSettings()).opencodeUsage) return
      if (!force && Date.now() - goTried < 4 * 60_000) return
      goTried = Date.now()
      const r = await fetchGoUsage(key, Date.now())
      if (!(await orca.secrets.get(GO_KEY))) return
      if (r.ok) { goUsage = r.usage; goError = null } else goError = r.error
      orca.panels.post('agents.changed', { at: Date.now() })
    })().catch(() => { goError = "Couldn't read your OpenCode Go limits." }).finally(() => { goBusy = null })
    goBusy = run
    return run
  }

  function forgetGo(): void {
    goUsage = null
    goError = null
    goTried = 0
  }

  function forgetClaudeLimits(): void {
    claudeReal = null
    claudeLimitsError = null
    claudeLimitsTried = 0
  }

  async function rescheduleAgents(minutes: number): Promise<void> {
    if (agentTimer) clearInterval(agentTimer)
    agentTimer = null
    if (!agentsOn(await readSettings()).length) return
    const handle = setInterval(() => detach(runAgentScan()), minutes * 60_000)
    ;(handle as unknown as { unref?: () => void }).unref?.()
    agentTimer = handle
  }

  // Turning one on reads its files; turning one off forgets everything read from them; with both off nothing is kept at all.
  async function applyAgentSettings(): Promise<void> {
    const settings = await readSettings()
    if (agentsOn(settings).length === 0) {
      agentEpoch++
      agentLoad = null
      agentError = null
      agentProgress = null
      agentAgain = false
      if (agentTimer) clearInterval(agentTimer)
      agentTimer = null
      forgetClaudeLimits()
      forgetGo()
      await clearAgentStore()
    } else {
      if (!limitsOn(settings)) forgetClaudeLimits()
      else detach(refreshClaudeLimits(false))
      if (!settings.opencodeUsage) forgetGo()
      else detach(refreshGo(false))
      const st = await loadAgentState()
      if (await dropOffAgents(st)) await writeAgentStore(st)
      detach(runAgentScan(true))
      await rescheduleAgents(settings.refreshMinutes)
    }
    orca.panels.post('agents.changed', { at: Date.now() })
  }

  orca.panels.handle('agents.get', async (): Promise<AgentsView> => {
    const settings = await readSettings()
    const on = agentsOn(settings)
    const enabled = Object.fromEntries(AGENT_KINDS.map((k) => [k, on.includes(k)])) as Record<AgentKind, boolean>
    const present = await presentKinds(agentRoots())
    const hasGoKey = (await orca.secrets.get(GO_KEY)) !== null
    // OpenCode has a tab when its database is here, or when a Go key is connected.
    present.opencode = present.opencode || hasGoKey
    const limitsError = limitsOn(settings) ? claudeLimitsError : null
    const go = { connected: hasGoKey, error: hasGoKey && settings.opencodeUsage ? goError : null }
    const notes = { ...agentNotes }
    if (!on.length) return { enabled, present, scanning: null, scannedAt: null, error: null, agents: [], limitsError, go, notes }
    const st = await loadAgentState()
    const now = Date.now()
    const view = (k: AgentKind) => agentView(st, k, now, k === 'claude' ? claudeReal : null, k === 'opencode' && goUsage && settings.opencodeUsage ? goWindows(goUsage, now) : undefined)
    return { enabled, present, scanning: agentScan ? agentProgress ?? { done: 0, total: 0 } : null, scannedAt: st.scannedAt, error: agentError, agents: on.map(view), limitsError, go, notes }
  })

  orca.panels.handle('agents.scan', async () => {
    const settings = await readSettings()
    if (agentsOn(settings).length) detach(runAgentScan())
    if (limitsOn(settings)) detach(refreshClaudeLimits(true))
    if (settings.opencodeUsage) detach(refreshGo(true))
    return { ok: true as const }
  })

  // The OpenCode Go key is checked against OpenCode first, then kept in the encrypted secret store like the other keys. It never goes back to the panel.
  orca.panels.handle('opencode.connect', async ({ apiKey }) => {
    const key = String(apiKey ?? '').trim()
    if (!key || /\s/.test(key)) return { ok: false as const, error: 'Enter your OpenCode Go API key.' }
    const r = await fetchGoUsage(key, Date.now())
    if (!r.ok) return { ok: false as const, error: r.error }
    await orca.secrets.set(GO_KEY, key)
    goUsage = r.usage
    goError = null
    goTried = Date.now()
    orca.panels.post('agents.changed', { at: Date.now() })
    return { ok: true as const }
  })

  orca.panels.handle('opencode.disconnect', async () => {
    await orca.secrets.delete(GO_KEY)
    forgetGo()
    orca.panels.post('agents.changed', { at: Date.now() })
    return { ok: true as const }
  })

  // ---- optional DeepSeek account: balance only; its failures never fail the OpenRouter refresh ----
  type DsMeta = { error: string | null; authFailed: boolean }
  let dsEpoch = 0

  async function refreshDeepSeek(): Promise<void> {
    const key = await orca.secrets.get(DS_KEY)
    if (!key) return
    const mine = dsEpoch
    try {
      const account = await getBalance(key)
      if (mine !== dsEpoch) return
      const now = Date.now()
      const before = await load<DeepSeekSnapshot[]>('dsSnapshots', [])
      let days = (await orca.storage.get('dsDays')) == null ? daysFromSnapshots(before) : await load<DsDays>('dsDays', {})
      for (const b of account.balances) days = addToDays(days, [...before].reverse().find((s) => s.currency === b.currency), { t: now, currency: b.currency, total: b.total })
      await orca.storage.set('dsCache', { ...account, at: now } as never)
      await orca.storage.set('dsSnapshots', addSnapshots(before, account, now) as never)
      await orca.storage.set('dsDays', days as never)
      await orca.storage.set('dsMeta', { error: null, authFailed: false } as never)
    } catch (e) {
      if (mine !== dsEpoch) return
      orca.log(`deepseek refresh failed: ${e instanceof DeepSeekError ? e.code : 'error'}`)
      await orca.storage.set('dsMeta', { error: describeDeepSeekError(e), authFailed: e instanceof DeepSeekError && e.code === 'unauthorized' } as never)
    }
  }

  async function deepSeekView(): Promise<DeepSeekView | null> {
    if (!(await orca.secrets.get(DS_KEY))) return null
    const cache = await load<(DeepSeekAccount & { at: number }) | null>('dsCache', null)
    const snaps = await load<DeepSeekSnapshot[]>('dsSnapshots', [])
    const meta = await load<DsMeta>('dsMeta', { error: null, authFailed: false })
    const now = Date.now()
    // Accounts tracked before daily records existed get them rebuilt from the readings kept.
    const days = (await orca.storage.get('dsDays')) == null ? daysFromSnapshots(snaps) : await load<DsDays>('dsDays', {})
    return {
      label: await load<string>('dsLabel', 'DeepSeek key'),
      available: cache ? cache.available : null,
      balances: (cache?.balances ?? []).map((b) => {
        const burn = burnPerDay(snaps, b.currency, now)
        const midnight = Date.parse(new Date(now).toISOString().slice(0, 10) + 'T00:00:00Z')
        return { ...b, burnPerDay: burn, daysLeft: burn && burn > 0 ? b.total / burn : null, spentToday: spentSince(snaps, b.currency, midnight), history: balanceHistory(snaps, b.currency), stats: dsStats(days, b.currency, now, b.total, burn, burn && burn > 0 ? b.total / burn : null) }
      }),
      updatedAt: cache ? cache.at : null,
      error: meta.error,
      authFailed: meta.authFailed,
    }
  }

  orca.panels.handle('deepseek.get', () => deepSeekView())

  orca.panels.handle('deepseek.save', async ({ apiKey }) => {
    const key = String(apiKey ?? '').trim()
    if (!key || /\s/.test(key)) return { ok: false as const, error: 'Enter your DeepSeek API key.' }
    let account: DeepSeekAccount
    try {
      account = await getBalance(key)
    } catch (e) {
      return { ok: false as const, error: describeDeepSeekError(e) }
    }
    dsEpoch++
    for (const k of DS_STORE) await orca.storage.delete(k)
    await orca.secrets.set(DS_KEY, key)
    const now = Date.now()
    const label = maskKey(key)
    await orca.storage.set('dsLabel', label as never)
    await orca.storage.set('dsCache', { ...account, at: now } as never)
    await orca.storage.set('dsSnapshots', addSnapshots([], account, now) as never)
    await orca.storage.set('dsDays', daysFromSnapshots(account.balances.map((b) => ({ t: now, currency: b.currency, total: b.total }))) as never)
    await orca.storage.set('dsMeta', { error: null, authFailed: false } as never)
    orca.panels.post('report.changed', { at: now })
    detach(updateStatusBar())
    return { ok: true as const, label }
  })

  orca.panels.handle('deepseek.test', async () => {
    if (!(await orca.secrets.get(DS_KEY))) return { ok: false as const, error: 'No DeepSeek key saved.' }
    await refreshDeepSeek()
    detach(updateStatusBar())
    const meta = await load<DsMeta>('dsMeta', { error: null, authFailed: false })
    return meta.error ? { ok: false as const, error: meta.error } : { ok: true as const }
  })

  orca.panels.handle('deepseek.clear', async () => {
    dsEpoch++
    await orca.secrets.delete(DS_KEY)
    for (const k of DS_STORE) await orca.storage.delete(k)
    orca.panels.post('report.changed', { at: Date.now() })
    detach(updateStatusBar())
    return { ok: true as const }
  })

  orca.panels.handle('status.get', () => status())

  // Verifies a management key; the label OpenRouter reports is masked, so it is safe to show.
  async function verifyKey(key: string): Promise<{ ok: true; label: string } | { ok: false; error: string }> {
    try {
      const client = createClient({ key })
      const meta = await getKeyMeta(client)
      if (!meta.isManagement) {
        return { ok: false, error: 'That key is not a management key. Create one under OpenRouter Settings → Management Keys.' }
      }
      await getCredits(client)
      return { ok: true, label: meta.label }
    } catch (e) {
      return { ok: false, error: describeError(e) }
    }
  }

  orca.panels.handle('keys.save', async ({ mgmtKey }) => {
    const mgmt = mgmtKey.trim()
    if (!mgmt || /\s/.test(mgmt)) return { ok: false as const, error: 'Enter the management key.' }
    const verified = await verifyKey(mgmt)
    if (!verified.ok) return verified
    const previous = await orca.secrets.get(MGMT_KEY)
    try {
      await orca.secrets.set(MGMT_KEY, mgmt)
    } catch {
      return {
        ok: false as const,
        error: "Couldn't store the key: Orca has no secure key store here. On Linux, install a keyring service such as gnome-keyring, then try again.",
      }
    }
    epoch++
    // A different key may belong to another account: its numbers must not mix with the old ones.
    if (previous !== null && previous !== mgmt) {
      await wipeCaches()
      await orca.storage.delete('alerts')
    }
    await orca.storage.set(KEY_LABEL, verified.label as never)
    await orca.storage.set('meta', EMPTY_META as never)
    await refresh()
    await reschedule()
    return verified
  })

  orca.panels.handle('connection.test', async () => {
    const key = await orca.secrets.get(MGMT_KEY)
    if (!key) return { ok: false as const, error: 'No management key configured.' }
    const verified = await verifyKey(key)
    if (verified.ok) await orca.storage.set(KEY_LABEL, verified.label as never)
    return verified
  })

  orca.panels.handle('keys.clear', async () => {
    epoch++
    await orca.secrets.delete(MGMT_KEY)
    await wipeCaches()
    for (const k of ['alerts', KEY_LABEL]) await orca.storage.delete(k)
    await updateStatusBar()
    await postStatus()
    orca.panels.post('report.changed', { at: Date.now() })
    return { ok: true as const }
  })

  orca.panels.handle('settings.get', () => readSettings())

  async function applySettings(patch: Partial<Settings>): Promise<Settings> {
    const current = await readSettings()
    const next: Settings = { ...current }
    if (patch.refreshMinutes !== undefined) next.refreshMinutes = Math.round(clampNumber(patch.refreshMinutes, 1, 120, next.refreshMinutes))
    if (patch.lowBalanceUsd !== undefined) next.lowBalanceUsd = clampNumber(patch.lowBalanceUsd, 0, 1_000_000, next.lowBalanceUsd)
    if (patch.dailyBudgetUsd !== undefined) next.dailyBudgetUsd = clampNumber(patch.dailyBudgetUsd, 0, 1_000_000, next.dailyBudgetUsd)
    if (patch.monthlyBudgetUsd !== undefined) next.monthlyBudgetUsd = clampNumber(patch.monthlyBudgetUsd, 0, 1_000_000, next.monthlyBudgetUsd)
    if (typeof patch.notifications === 'boolean') next.notifications = patch.notifications
    if (typeof patch.statusBar === 'boolean') next.statusBar = patch.statusBar
    if (typeof patch.includeByok === 'boolean') next.includeByok = patch.includeByok
    if (patch.bannerStyle !== undefined && BANNER_STYLES.includes(patch.bannerStyle)) next.bannerStyle = patch.bannerStyle
    if (patch.bannerColor !== undefined && BANNER_COLORS.includes(patch.bannerColor)) next.bannerColor = patch.bannerColor
    if (typeof patch.bannerVivid === 'boolean') next.bannerVivid = patch.bannerVivid
    if (typeof patch.claudeUsage === 'boolean') next.claudeUsage = patch.claudeUsage
    if (typeof patch.codexUsage === 'boolean') next.codexUsage = patch.codexUsage
    if (typeof patch.opencodeUsage === 'boolean') next.opencodeUsage = patch.opencodeUsage
    if (typeof patch.ompUsage === 'boolean') next.ompUsage = patch.ompUsage
    const changed = (Object.keys(next) as (keyof Settings)[]).filter((k) => next[k] !== current[k])
    for (const k of changed) await orca.settings.set(k, next[k])
    // Alerts re-arm only when a threshold they depend on changed.
    if (changed.some((k) => ['lowBalanceUsd', 'dailyBudgetUsd', 'monthlyBudgetUsd'].includes(k))) {
      const alerts = await load<Alerts>('alerts', EMPTY_ALERTS)
      if (changed.includes('lowBalanceUsd')) { alerts.lowFired = false; alerts.dsLowFired = false }
      if (changed.includes('dailyBudgetUsd')) alerts.budgetFiredDate = null
      if (changed.includes('monthlyBudgetUsd')) alerts.monthlyFiredMonth = null
      await orca.storage.set('alerts', alerts as never)
    }
    if (changed.some((k) => k === 'claudeUsage' || k === 'codexUsage' || k === 'opencodeUsage' || k === 'ompUsage')) await applyAgentSettings()
    if (changed.length > 0) {
      await updateStatusBar()
      if (changed.includes('refreshMinutes')) await reschedule()
      orca.panels.post('report.changed', { at: Date.now() })
    }
    return next
  }

  // Changes apply one at a time, so two quick edits cannot overwrite each other's fields.
  let settingsQueue: Promise<unknown> = Promise.resolve()
  orca.panels.handle('settings.set', (patch) => {
    const run = settingsQueue.then(() => applySettings(patch))
    settingsQueue = run.catch(() => undefined)
    return run
  })

  // The person's own label for which agent or app uses a key. OpenRouter has no per-session data, so
  // this is how spend can be grouped by agent. Labels live in storage and go when the key is wiped.
  orca.panels.handle('key.setAgent', async ({ hash, agent }) => {
    if (typeof hash !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(hash)) {
      throw Object.assign(new Error('Invalid key.'), { code: 'invalid_params' })
    }
    const label = typeof agent === 'string' ? agent.replace(/\s+/g, ' ').trim().slice(0, 40) : ''
    const all = await load<Record<string, string>>('keyAgents', {})
    if (label) all[hash] = label
    else delete all[hash]
    await orca.storage.set('keyAgents', all as never)
    orca.panels.post('report.changed', { at: Date.now() })
    return { ok: true as const, agent: label || null }
  })

  orca.panels.handle('report.get', ({ range, measure }) => currentReport(range, measure))

  orca.panels.handle('export.csv', async ({ range, kind }) => {
    if (!['7d', '30d', 'all'].includes(range) || !['daily', 'models', 'keys'].includes(kind)) {
      throw Object.assign(new Error('Invalid export range or kind.'), { code: 'invalid_params' })
    }
    const settings = await readSettings()
    const report = await currentReport(range, 'cost', settings)
    if (!report) throw new Error('No usage data to export. Connect and refresh first.')
    return reportCsv(report, kind, settings.includeByok)
  })

  orca.panels.handle('refresh', () => refresh())

  orca.settings.onDidChange(({ key }) => {
    if (key === 'refreshMinutes') detach(reschedule())
    else if (key === 'claudeUsage' || key === 'codexUsage' || key === 'opencodeUsage' || key === 'ompUsage') detach(applyAgentSettings())
    else detach(updateStatusBar())
  })

  detach(updateStatusBar())
  detach(reschedule())
  // Read the session files on start, if they are being read at all.
  // With both off, nothing from an earlier read is kept.
  detach(readSettings().then((s) => {
    if (!agentsOn(s).length) return clearAgentStore()
    // Claude's limits are asked for right away: the first read of a long history can take a minute.
    detach(refreshClaudeLimits(false))
    detach(refreshGo(false))
    return runAgentScan()
  }))
  // Refresh on start so the status bar is current, but only when the cache is older than a minute.
  detach(load<Meta>('meta', EMPTY_META).then(async (meta) => {
    if (!(await anyAccount())) return
    // With only DeepSeek there is no OpenRouter refresh time, so read it now.
    if (!(await orca.secrets.get(MGMT_KEY)) || meta.lastRefreshAt === null || Date.now() - meta.lastRefreshAt > 60_000) await refresh()
  }))
}

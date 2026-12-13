// The plugin's worker: owns the API keys, the network, the cache and the alerts. The panel only
// asks it for finished reports (src/protocol.ts) and never sees a key.
import type { OrcaWorkerApi } from 'orca/worker'
import type { AccountRefreshResult, AgentsView, DayRow, DeepSeekView, ExportKind, KeyInfo, Measure, Range, RefreshResult, Report, Settings, Status } from './protocol'
import { BANNER_COLORS, BANNER_STYLES, EXPORT_KINDS, MEASURES } from './protocol'
import { OpenRouterError, createClient, getActivity, getCredits, getKeyActivity, getKeyMeta, listKeys } from './core/openrouter'
import { buildReport, isRange, keyMayHaveRecentActivity, normalizeActivity, normalizeKeys } from './core/report'
import { addSnapshot, mergeDays, pruneRows, type Snapshot } from './core/history'
import { addSnapshots, addToDays, balanceExtras, daysFromSnapshots, dsStats, describeDeepSeekError, getBalance, maskKey, DeepSeekError, type DeepSeekAccount, type DeepSeekSnapshot, type DsDays } from './core/deepseek'
import { reportCsv } from './core/csv'
import { fetchClaudeLimits } from './node/claude-limits'
import { readOpenCodeLogin } from './node/opencode-login'
import { fetchGoUsage, goWindows, type GoUsage } from './core/opencode-go'
import type { ClaudeLimits } from './core/claude-limits'
import { AGENT_KINDS, agentView, emptyState, forgetAgent, unpackState, type AgentKind, type AgentState } from './core/agents'
import { deleteStateFile, readStateFile, resolveStateDir, writeStateFile } from './node/state-file'
import { deleteAccountState, readAccountState, writeAccountState, OPENROUTER_STATE_FILE, DEEPSEEK_STATE_FILE } from './node/account-state'
import type { AgentSettingKey } from './core/agent-registry'
import { utcDay } from './core/dates'
import { agentRoots, presentKinds, scanAgents } from './node/agent-scan'

const MGMT_KEY = 'mgmtKey'
const DS_KEY = 'deepseekKey'

/** Every storage key the worker uses, in one place: wipe lists and load/save calls all derive from this. */
const KEYS = {
  meta: 'meta',
  keyLabel: 'keyLabel',
  cache: 'cache',
  rows: 'rows',
  snapshots: 'snapshots',
  alerts: 'alerts',
  keyRows: 'keyRows',
  keyFetch: 'keyFetch',
  keyAgents: 'keyAgents',
  dsLabel: 'dsLabel',
  dsCache: 'dsCache',
  dsSnapshots: 'dsSnapshots',
  dsDays: 'dsDays',
  dsMeta: 'dsMeta',
  agentState: 'agentState',
} as const
type StorageKey = (typeof KEYS)[keyof typeof KEYS]
/** Legacy only: an older agent state is split into `agentState.0`, `agentState.1` and so on (the state itself now lives in its cache file). */
type AgentPartKey = `${typeof KEYS.agentState}.${number}`
type AnyStorageKey = StorageKey | AgentPartKey

/** Storage for the optional DeepSeek account; all of it goes when its key is removed. */
const DS_STORE: readonly StorageKey[] = [KEYS.dsLabel, KEYS.dsCache, KEYS.dsSnapshots, KEYS.dsMeta, KEYS.dsDays]

/** OpenRouter's cached account data; all of it goes when its key changes or is removed. */
const CACHE_KEYS: readonly StorageKey[] = [KEYS.rows, KEYS.snapshots, KEYS.cache, KEYS.meta, KEYS.keyRows, KEYS.keyFetch, KEYS.keyAgents]

interface Cache {
  credits: { totalCredits: number; totalUsage: number } | null
  keys: KeyInfo[]
}
/** History and account rows move together so one refresh is one recoverable file replacement. */
interface OpenRouterState {
  cache: Cache
  rows: DayRow[]
  snapshots: Snapshot[]
  keyRows: Record<string, DayRow[]>
  keyFetch: Record<string, { usage: number; day: string }>
  keyAgents: Record<string, string>
}
interface DeepSeekState {
  cache: (DeepSeekAccount & { at: number }) | null
  snapshots: DeepSeekSnapshot[]
  days: DsDays
  meta: { error: string | null; authFailed: boolean }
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

const EMPTY_CACHE: Cache = { credits: null, keys: [] }
const EMPTY_META: Meta = { lastRefreshAt: null, lastError: null, errorSince: null }
const EMPTY_ALERTS: Alerts = { lowFired: false, budgetFiredDate: null, monthlyFiredMonth: null }

/** The settings key that turns each agent on, derived from the registry. */
const AGENT_USAGE_KEYS: readonly AgentSettingKey[] = AGENT_KINDS.map((k): AgentSettingKey => `${k}Usage`)
const AGENT_USAGE_KEY_SET: ReadonlySet<string> = new Set(AGENT_USAGE_KEYS)
/** Whether a settings key is one of the per-agent `*Usage` switches. */
const isAgentSetting = (k: string): k is AgentSettingKey => AGENT_USAGE_KEY_SET.has(k)
const AGENT_DEFAULTS = Object.fromEntries(AGENT_USAGE_KEYS.map((k) => [k, true])) as Record<AgentSettingKey, boolean>

const DEFAULT_SETTINGS: Settings = {
  refreshMinutes: 5,
  lowBalanceUsd: 5,
  dailyBudgetUsd: 0,
  monthlyBudgetUsd: 0,
  notifications: true,
  includeByok: true,
  bannerStyle: 'quiet',
  bannerColor: 'purple',
  bannerVivid: false,
  ...AGENT_DEFAULTS,
  showOpenrouter: true,
  showDeepseek: true,
}

// ---- the settings spec: one table each for numbers, booleans and enums; readSettings/applySettings loop over them ----
type NumberSettingKey = 'refreshMinutes' | 'lowBalanceUsd' | 'dailyBudgetUsd' | 'monthlyBudgetUsd'
type BoolSettingKey = 'notifications' | 'includeByok' | 'bannerVivid' | 'showOpenrouter' | 'showDeepseek'
type EnumSettingKey = 'bannerStyle' | 'bannerColor'

interface NumberSpec {
  min: number
  max: number
  /** refreshMinutes has always been rounded after clamping; the USD settings have not. */
  round?: boolean
}
/** The exact bounds (and rounding) both settings directions have always used. */
const NUMBER_SETTINGS: Record<NumberSettingKey, NumberSpec> = {
  refreshMinutes: { min: 1, max: 120, round: true },
  lowBalanceUsd: { min: 0, max: 1_000_000 },
  dailyBudgetUsd: { min: 0, max: 1_000_000 },
  monthlyBudgetUsd: { min: 0, max: 1_000_000 },
}
const NUMBER_SETTING_KEYS = Object.keys(NUMBER_SETTINGS) as NumberSettingKey[]
/** The on/off settings that are not per-agent switches. */
const BOOL_SETTINGS: readonly BoolSettingKey[] = ['notifications', 'includeByok', 'bannerVivid', 'showOpenrouter', 'showDeepseek']
const ENUM_SETTINGS = { bannerStyle: BANNER_STYLES, bannerColor: BANNER_COLORS } as const
const ENUM_SETTING_KEYS = Object.keys(ENUM_SETTINGS) as EnumSettingKey[]
/** Alerts re-arm only when a threshold they depend on changed. */
const ALERT_REARM_KEYS: ReadonlySet<keyof Settings> = new Set(['lowBalanceUsd', 'dailyBudgetUsd', 'monthlyBudgetUsd'])

const isEnumValue = <K extends EnumSettingKey>(k: K, v: unknown): v is Settings[K] => (ENUM_SETTINGS[k] as readonly unknown[]).includes(v)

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

/** The DeepSeek balance in dollars, which the alerts and the budget total count; null without one. */
const usdBalance = (view: DeepSeekView | null): DeepSeekView['balances'][number] | null => view?.balances.find((b) => b.currency === 'USD') ?? null

// The readable half of the settings table: each helper copies one entry from the raw store into the
// outgoing Settings, falling back to the default when the stored value is not the right shape.
const readNumberSetting = <K extends NumberSettingKey>(raw: Record<string, unknown>, out: Settings, k: K): void => {
  const spec = NUMBER_SETTINGS[k]
  const n = clampNumber(raw[k], spec.min, spec.max, DEFAULT_SETTINGS[k])
  out[k] = spec.round ? Math.round(n) : n
}
const readBoolSetting = <K extends BoolSettingKey>(raw: Record<string, unknown>, out: Settings, k: K): void => {
  out[k] = typeof raw[k] === 'boolean' ? (raw[k] as boolean) : DEFAULT_SETTINGS[k]
}
const readEnumSetting = <K extends EnumSettingKey>(raw: Record<string, unknown>, out: Settings, k: K): void => {
  out[k] = isEnumValue(k, raw[k]) ? (raw[k] as Settings[K]) : DEFAULT_SETTINGS[k]
}

// The writing half: a patch entry is clamped/validated exactly as readSettings would read it back.
const applyNumberSetting = <K extends NumberSettingKey>(next: Settings, k: K, v: number | undefined): void => {
  if (v === undefined) return
  const spec = NUMBER_SETTINGS[k]
  const n = clampNumber(v, spec.min, spec.max, next[k])
  next[k] = spec.round ? Math.round(n) : n
}
const applyBoolSetting = <K extends BoolSettingKey>(next: Settings, k: K, v: boolean | undefined): void => {
  if (typeof v === 'boolean') next[k] = v
}
const applyEnumSetting = <K extends EnumSettingKey>(next: Settings, k: K, v: Settings[K] | undefined): void => {
  if (v !== undefined && isEnumValue(k, v)) next[k] = v
}

export default function activate(orca: OrcaWorkerApi): void {
  // Background work nobody awaits: a rejection here would crash the worker, so log it instead.
  const detach = (p: Promise<unknown>): void => {
    p.catch((e) => orca.log(`background task failed: ${e instanceof Error ? e.message : 'error'}`))
  }

  let timer: ReturnType<typeof setInterval> | null = null

  async function load<T>(key: AnyStorageKey, empty: T): Promise<T> {
    const value = await orca.storage.get(key)
    return value == null ? empty : (value as T)
  }

  /** The one place a value is written to storage: the store's JSON type never matches our shapes exactly. */
  async function save<T>(key: AnyStorageKey, value: T): Promise<void> {
    await orca.storage.set(key, value as never)
  }

  const accountDir = resolveStateDir()
  let openRouterLegacyCleaned = false
  let deepSeekLegacyCleaned = false
  let openRouterTail: Promise<void> = Promise.resolve()
  function withOpenRouterLock<T>(run: () => Promise<T>): Promise<T> {
    const result = openRouterTail.then(run)
    openRouterTail = result.then(() => undefined, () => undefined)
    return result
  }

  function loadOpenRouterState(): Promise<OpenRouterState> {
    return withOpenRouterLock(loadOpenRouterStateUnlocked)
  }

  async function loadOpenRouterStateUnlocked(): Promise<OpenRouterState> {
    const stored = await readAccountState<OpenRouterState>(accountDir, OPENROUTER_STATE_FILE)
    if (stored && stored.cache && Array.isArray(stored.rows) && Array.isArray(stored.snapshots)) {
      if (!openRouterLegacyCleaned) {
        for (const k of [KEYS.cache, KEYS.rows, KEYS.snapshots, KEYS.keyRows, KEYS.keyFetch, KEYS.keyAgents] as const) await orca.storage.delete(k)
        openRouterLegacyCleaned = true
      }
      return { cache: { credits: stored.cache.credits ?? null, keys: stored.cache.keys ?? [] }, rows: stored.rows, snapshots: stored.snapshots, keyRows: stored.keyRows ?? {}, keyFetch: stored.keyFetch ?? {}, keyAgents: stored.keyAgents ?? {} }
    }
    if (stored !== null) throw new Error('Invalid OpenRouter account state')
    // Upgrade existing installations in place. The old values are deleted only after the complete
    // replacement file is durable, so a failed migration remains retryable on the next read.
    const legacy: OpenRouterState = {
      cache: await load<Cache>(KEYS.cache, EMPTY_CACHE),
      rows: await load<DayRow[]>(KEYS.rows, []),
      snapshots: await load<Snapshot[]>(KEYS.snapshots, []),
      keyRows: await load<Record<string, DayRow[]>>(KEYS.keyRows, {}),
      keyFetch: await load<Record<string, { usage: number; day: string }>>(KEYS.keyFetch, {}),
      keyAgents: await load<Record<string, string>>(KEYS.keyAgents, {}),
    }
    if (legacy.cache.credits || legacy.cache.keys.length || legacy.rows.length || legacy.snapshots.length || Object.keys(legacy.keyRows).length || Object.keys(legacy.keyFetch).length || Object.keys(legacy.keyAgents).length) {
      await writeAccountState(accountDir, OPENROUTER_STATE_FILE, legacy)
      for (const k of [KEYS.cache, KEYS.rows, KEYS.snapshots, KEYS.keyRows, KEYS.keyFetch, KEYS.keyAgents] as const) await orca.storage.delete(k)
    }
    return legacy
  }

  async function saveOpenRouterState(state: OpenRouterState): Promise<void> {
    await writeAccountState(accountDir, OPENROUTER_STATE_FILE, state)
  }

  async function loadDeepSeekState(): Promise<DeepSeekState> {
    const stored = await readAccountState<DeepSeekState>(accountDir, DEEPSEEK_STATE_FILE)
    if (stored && Array.isArray(stored.snapshots)) {
      if (!deepSeekLegacyCleaned) {
        for (const k of [KEYS.dsCache, KEYS.dsSnapshots, KEYS.dsDays, KEYS.dsMeta] as const) await orca.storage.delete(k)
        deepSeekLegacyCleaned = true
      }
      return { cache: stored.cache ?? null, snapshots: stored.snapshots, days: stored.days ?? daysFromSnapshots(stored.snapshots), meta: stored.meta ?? { error: null, authFailed: false } }
    }
    if (stored !== null) throw new Error('Invalid DeepSeek account state')
    const legacy: DeepSeekState = {
      cache: await load<(DeepSeekAccount & { at: number }) | null>(KEYS.dsCache, null),
      snapshots: await load<DeepSeekSnapshot[]>(KEYS.dsSnapshots, []),
      days: (await orca.storage.get(KEYS.dsDays)) == null ? {} : await load<DsDays>(KEYS.dsDays, {}),
      meta: await load(KEYS.dsMeta, { error: null, authFailed: false }),
    }
    if (legacy.cache || legacy.snapshots.length || Object.keys(legacy.days).length) {
      if (!Object.keys(legacy.days).length && legacy.snapshots.length) legacy.days = daysFromSnapshots(legacy.snapshots)
      await writeAccountState(accountDir, DEEPSEEK_STATE_FILE, legacy)
      for (const k of [KEYS.dsCache, KEYS.dsSnapshots, KEYS.dsDays, KEYS.dsMeta] as const) await orca.storage.delete(k)
    }
    return legacy
  }

  async function saveDeepSeekState(state: DeepSeekState): Promise<void> {
    await writeAccountState(accountDir, DEEPSEEK_STATE_FILE, state)
  }

  async function status(): Promise<Status> {
    const meta = await load<Meta>(KEYS.meta, EMPTY_META)
    const deepseek = await loadDeepSeekState()
    const accounts = { openrouter: (await orca.secrets.get(MGMT_KEY)) !== null, deepseek: (await orca.secrets.get(DS_KEY)) !== null }
    return {
      configured: accounts.openrouter || accounts.deepseek,
      accounts,
      keyLabel: await load<string | null>(KEYS.keyLabel, null),
      refreshing: refreshing !== null,
      lastRefreshAt: meta.lastRefreshAt,
      lastError: meta.lastError,
      accountObservedAt: { openrouter: meta.lastRefreshAt, deepseek: deepseek.cache?.at ?? null },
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
    const out = { ...DEFAULT_SETTINGS }
    for (const k of NUMBER_SETTING_KEYS) readNumberSetting(raw, out, k)
    for (const k of BOOL_SETTINGS) readBoolSetting(raw, out, k)
    for (const k of ENUM_SETTING_KEYS) readEnumSetting(raw, out, k)
    for (const k of AGENT_USAGE_KEYS) out[k] = typeof raw[k] === 'boolean' ? (raw[k] as boolean) : DEFAULT_SETTINGS[k]
    return out
  }

  // A failed notification is logged and treated as shown: retrying it on every poll would only spam.
  async function notify(params: { title: string; body: string }): Promise<void> {
    try {
      await orca.host.call('notifications.show', params)
    } catch (e) {
      orca.log(`notification failed: ${e instanceof Error ? e.message : 'error'}`)
    }
  }

  // One notification per threshold crossing, not one per poll. The DeepSeek view is read once here and
  // handed to the low-balance check that follows, since both alerts look at the same balance numbers.
  async function checkAlerts(
    fresh: { openrouter: boolean; deepseek: boolean },
    scope: 'provider' | 'shared',
  ): Promise<{ settings: Settings; ds: DeepSeekView | null }> {
    const cache = (await loadOpenRouterState()).cache
    const alerts = await load<Alerts>(KEYS.alerts, EMPTY_ALERTS)
    const next = { ...alerts }
    const settings = await readSettings()
    // A source switched off in Settings is out of every alert and total, though it keeps being read so its history carries on.
    const orOn = settings.showOpenrouter, dsOn = settings.showDeepseek
    const ds = dsOn && fresh.deepseek ? await deepSeekView() : null
    const dsUsd = usdBalance(ds)
    const remaining = cache.credits && orOn && fresh.openrouter ? cache.credits.totalCredits - cache.credits.totalUsage : null
    const low = settings.lowBalanceUsd
    if (scope === 'provider' && remaining !== null && low > 0 && remaining < low) {
      if (!alerts.lowFired) {
        next.lowFired = true
        if (settings.notifications) await notify({
          title: 'OpenRouter credits low',
          body: `${usd(remaining)} left (alert threshold ${usd(low)}).`,
        })
      }
    } else if (scope === 'provider' && (fresh.openrouter || !orOn)) {
      next.lowFired = false
    }
    // Shared budgets run once after all configured providers in this refresh have settled. A
    // failed or hidden provider must not be treated as fresh zero spend.
    const configuredOr = (await orca.secrets.get(MGMT_KEY)) !== null
    const configuredDs = (await orca.secrets.get(DS_KEY)) !== null
    const sharedReady = scope === 'shared'
      && (!orOn || !configuredOr || fresh.openrouter)
      && (!dsOn || !configuredDs || fresh.deepseek)
    if (sharedReady) {
      // Budgets cover what you spend across accounts: OpenRouter's measured spend plus DeepSeek's
      // estimate from its balance, when that balance is in dollars.
      const budget = settings.dailyBudgetUsd
      const orReport = cache.credits && orOn && fresh.openrouter ? await currentReport('today', 'cost', settings) : null
      const orToday = !orOn || !configuredOr ? 0 : orReport?.tiles.today ?? null
      const dsToday = dsOn && fresh.deepseek ? dsUsd?.spentToday ?? null : null
      const dailyReady = (orToday !== null) && (!dsOn || !configuredDs || dsToday !== null)
      const today = (orToday ?? 0) + (dsToday ?? 0)
      const day = utcDay(Date.now())
      if (budget > 0 && dailyReady && today > budget && alerts.budgetFiredDate !== day) {
        next.budgetFiredDate = day
        if (settings.notifications) await notify({
          title: 'Daily API budget passed',
          body: dsToday != null && cache.credits && orOn
            ? `${usd(today)} spent today: OpenRouter ${usd(orToday)}, DeepSeek about ${usd(dsToday)} (budget ${usd(budget)}).`
            : `${usd(today)} spent today${dsToday != null ? ' on DeepSeek (estimate)' : ''} (budget ${usd(budget)}).`,
        })
      }
      // The month the same way: OpenRouter's month-to-date and projection, plus DeepSeek's estimates.
      const orMonth = settings.monthlyBudgetUsd > 0 && orOn && fresh.openrouter ? await currentReport('all', 'cost') : null
      const monthDs = settings.monthlyBudgetUsd > 0 && dsOn && fresh.deepseek ? dsUsd : null
      const dsMonth = monthDs?.stats.spentMonth ?? null
      const monthToDate = (orMonth?.tiles.monthToDate ?? 0) + (dsMonth ?? 0)
      const orProj = orMonth ? orMonth.tiles.monthProjected ?? orMonth.tiles.monthToDate ?? 0 : 0
      const dsProj = monthDs ? monthDs.stats.projectedMonth ?? dsMonth ?? 0 : 0
      const projected = (orMonth?.tiles.monthProjected != null || monthDs?.stats.projectedMonth != null) ? orProj + dsProj : null
      const monthReady = (!orOn || !configuredOr || orMonth?.tiles.monthToDate != null)
        && (!dsOn || !configuredDs || dsMonth != null)
      const overMonthly = monthReady && (orMonth || dsMonth != null) && Math.max(monthToDate, projected ?? 0) > settings.monthlyBudgetUsd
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
    }
    if (next.lowFired !== alerts.lowFired || next.budgetFiredDate !== alerts.budgetFiredDate || next.monthlyFiredMonth !== alerts.monthlyFiredMonth) {
      await save(KEYS.alerts, next)
    }
    return { settings, ds }
  }

  // The same low-balance threshold as OpenRouter, for a DeepSeek balance in dollars, plus "used up".
  async function checkDeepSeekAlert(settings: Settings, ds: DeepSeekView | null, fresh: boolean): Promise<void> {
    if (!settings.showDeepseek || !fresh) return
    if (!ds || ds.authFailed) return
    const usdBal = usdBalance(ds)
    const empty = ds.available === false
    const low = usdBal != null && settings.lowBalanceUsd > 0 && usdBal.total < settings.lowBalanceUsd
    const alerts = await load<Alerts>(KEYS.alerts, EMPTY_ALERTS)
    if (empty || low) {
      if (alerts.dsLowFired) return
      await save(KEYS.alerts, { ...alerts, dsLowFired: true })
      if (settings.notifications) {
        await notify({
          title: empty ? 'DeepSeek balance used up' : 'DeepSeek balance low',
          body: empty || !usdBal ? 'Top up to keep using the API.' : `${usd(usdBal.total)} left (alert threshold ${usd(settings.lowBalanceUsd)}).`,
        })
      }
    } else if (alerts.dsLowFired) {
      await save(KEYS.alerts, { ...alerts, dsLowFired: false })
    }
  }

  // Per-key activity (for the Keys tab's 7d/30d). A key is refetched only when its usage changed or
  // the UTC day rolled over; failures keep the previous rows and never fail the refresh. Network only:
  // the caller stores the result once it knows the refresh is still current.
  async function fetchKeyRows(
    client: ReturnType<typeof createClient>,
    keys: KeyInfo[],
    now: number,
    previous: Pick<OpenRouterState, 'keyRows' | 'keyFetch'>,
  ): Promise<{ rows: Record<string, DayRow[]>; fetched: Record<string, { usage: number; day: string }> }> {
    const day = utcDay(now)
    const rows = { ...previous.keyRows }
    const fetched = { ...previous.keyFetch }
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
    const stored = await loadOpenRouterState()
    const cache = stored.cache
    if (!cache.credits) return null
    const meta = await load<Meta>(KEYS.meta, EMPTY_META)
    settings ??= await readSettings()
    const agents = stored.keyAgents
    const report = buildReport({
      rows: stored.rows,
      keys: cache.keys,
      keyRows: stored.keyRows,
      credits: cache.credits,
      snapshots: stored.snapshots,
      observedAt: meta.lastRefreshAt,
      now: Date.now(),
      range,
      measure,
      includeByok: settings.includeByok,
      monthlyBudgetUsd: settings.monthlyBudgetUsd,
      stale: openRouterRuntimeError
        ? { since: openRouterRuntimeError.since, error: openRouterRuntimeError.error }
        : meta.lastError ? { since: meta.errorSince ?? Date.now(), error: meta.lastError } : null,
    })
    for (const k of report.keys) k.agent = agents[k.hash] ?? null
    return report
  }

  // Bumped whenever the key is saved or cleared. A refresh that started under an older value is
  // discarded instead of written, so a swapped or removed key never gets the old account's data back.
  let epoch = 0
  // If the account file itself cannot be written, keep the error visible for this worker lifetime.
  let openRouterRuntimeError: { error: string; since: number; authFailed: boolean } | null = null

  async function wipeCaches(): Promise<void> {
    await deleteAccountState(accountDir, OPENROUTER_STATE_FILE)
    for (const k of CACHE_KEYS) await orca.storage.delete(k)
  }

  async function refreshOpenRouter(key: string, myEpoch: number): Promise<AccountRefreshResult | null> {
    let meta = EMPTY_META
    const superseded = (): boolean => epoch !== myEpoch
    let persisting = false
    try {
      meta = await load<Meta>(KEYS.meta, EMPTY_META)
      const client = createClient({ key })
      // /activity without a date returns all 30 completed days in one call.
      const [credits, rawKeys, rawRows] = await Promise.all([getCredits(client), listKeys(client), getActivity(client)])
      const now = Date.now()
      const keys = normalizeKeys(rawKeys)
      persisting = true
      const previous = await withOpenRouterLock(async () => superseded() ? null : loadOpenRouterStateUnlocked())
      if (!previous) return null
      const keyData = await fetchKeyRows(client, keys, now, previous)
      const committed = await withOpenRouterLock(async () => {
        if (superseded()) return false
        const current = await loadOpenRouterStateUnlocked()
        const rows = pruneRows(mergeDays(current.rows, normalizeActivity(rawRows)), now)
        const snapshots = addSnapshot(current.snapshots, {
          t: now, totalUsage: credits.totalUsage, totalCredits: credits.totalCredits,
        })
        persisting = true
        await saveOpenRouterState({ ...current, cache: { credits, keys }, rows, snapshots, keyRows: keyData.rows, keyFetch: keyData.fetched })
        await save(KEYS.meta, { lastRefreshAt: now, lastError: null, errorSince: null, authFailed: false })
        return true
      })
      if (!committed) return null
      openRouterRuntimeError = null
      return { ok: true }
    } catch (e) {
      if (superseded()) return null
      const error = persisting
        ? "Couldn't save OpenRouter data. Your last saved data is still available."
        : describeError(e)
      const errorSince = meta.errorSince ?? Date.now()
      openRouterRuntimeError = { error, since: errorSince, authFailed: !persisting && isAuthProblem(e) }
      orca.log(`openrouter refresh ${persisting ? 'storage' : 'request'} failed: ${persisting ? 'error' : e instanceof OpenRouterError ? e.code : 'error'}`)
      try {
        const recorded = await withOpenRouterLock(async () => {
          if (superseded()) return false
          await save(KEYS.meta, { ...meta, lastError: error, errorSince, authFailed: !persisting && isAuthProblem(e) })
          return true
        })
        if (!recorded) return null
      } catch {
        orca.log('openrouter refresh error state could not be saved')
      }
      return { ok: false, error }
    }
  }

  // Each provider finishes and publishes on its own. Alert checks are serialized so simultaneous
  // completions cannot both read and fire the same shared threshold crossing.
  let alertTail: Promise<void> = Promise.resolve()
  async function publishProviderUpdate(account: 'openrouter' | 'deepseek', fresh: { openrouter: boolean; deepseek: boolean }): Promise<void> {
    try {
      orca.panels.post('report.changed', { at: Date.now(), updated: account })
    } catch (e) {
      orca.log(`could not publish ${account} update: ${e instanceof Error ? e.message : 'error'}`)
    }
    const run = alertTail.then(async () => {
      const alertState = await checkAlerts(fresh, 'provider')
      await checkDeepSeekAlert(alertState.settings, alertState.ds, fresh.deepseek)
    })
    alertTail = run.then(() => undefined, () => undefined)
    try {
      await run
    } catch (e) {
      orca.log(`post-refresh alert step failed: ${e instanceof Error ? e.message : 'error'}`)
    }
  }

  // Provider requests are independent. A stalled activity endpoint cannot prevent the other
  // balance from being persisted, published, or considered for alerts.
  async function doRefresh(myEpoch: number): Promise<RefreshResult> {
    const [key, dsKey] = await Promise.all([
      withOpenRouterLock(async () => epoch === myEpoch ? await orca.secrets.get(MGMT_KEY) : undefined),
      orca.secrets.get(DS_KEY),
    ])
    if (key === undefined) return { ok: false, error: 'The key changed during the refresh.' }
    if (!key && !dsKey) return { ok: false, error: 'No account connected.' }
    const fresh = { openrouter: false, deepseek: false }
    const openRouterTask: Promise<AccountRefreshResult | null> = key
      ? refreshOpenRouter(key, myEpoch).then(async (result) => {
          if (result) {
            fresh.openrouter = result.ok
            await publishProviderUpdate('openrouter', { ...fresh })
            if (result.ok) {
              try {
                if ((await orca.storage.get(KEYS.keyLabel)) == null) {
                  const label = await getKeyMeta(createClient({ key })).catch(() => null)
                  if (label) await withOpenRouterLock(async () => {
                    if (epoch === myEpoch && (await orca.storage.get(KEYS.keyLabel)) == null) await save(KEYS.keyLabel, label.label)
                  })
                }
              } catch (e) {
                orca.log(`openrouter label update failed: ${e instanceof Error ? e.message : 'error'}`)
              }
            }
          }
          return result
        })
      : Promise.resolve(null)
    const deepSeekTask: Promise<AccountRefreshResult | null> = dsKey
      ? refreshDeepSeek().then(async (result) => {
          if (result) {
            fresh.deepseek = result.ok
            await publishProviderUpdate('deepseek', { ...fresh })
          }
          return result
        })
      : Promise.resolve(null)
    const [openrouter, deepseek] = await Promise.all([openRouterTask, deepSeekTask])
    // Shared budgets use one complete-cycle snapshot. If an enabled configured account failed,
    // checkAlerts preserves the fired markers and waits for a cycle with complete fresh data.
    const settledFresh = {
      openrouter: openrouter?.ok === true,
      deepseek: deepseek?.ok === true,
    }
    const sharedRun = alertTail.then(async () => {
      await checkAlerts(settledFresh, 'shared')
    })
    alertTail = sharedRun.then(() => undefined, () => undefined)
    try {
      await sharedRun
    } catch (e) {
      orca.log(`post-refresh budget alert step failed: ${e instanceof Error ? e.message : 'error'}`)
    }
    if (key && dsKey) {
      const results = { openrouter, deepseek }
      const failure = openrouter?.ok === false ? openrouter : deepseek?.ok === false ? deepseek : null
      const hasSuccess = openrouter?.ok === true || deepseek?.ok === true
      return hasSuccess
        ? { ok: true, accounts: results }
        : { ok: false, error: failure?.error ?? 'The account changed during the refresh.', accounts: results }
    }
    return (key ? openrouter : deepseek) ?? { ok: false, error: 'The account changed during the refresh.' }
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
  const agentsOn = (s: Settings): AgentKind[] => AGENT_KINDS.filter((k) => s[`${k}Usage`] === true)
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
  /** The tail of the queue every agent-state file write/clear joins, so they run one at a time in call order. */
  let agentStoreChain: Promise<void> = Promise.resolve()
  /** The tail of the queue agent-settings applications join, so they run one at a time in call order (see applyAgentSettings). */
  let agentApplyChain: Promise<void> = Promise.resolve()

  // The agent state lives in the plugin's own cache file (src/node/state-file.ts), outside Orca's
  // storage quota. Older versions saved it there in pieces: agentState says how many,
  // agentState.0, .1, ... hold them. Those legacy parts are read once, migrated to the file, and
  // deleted; the file is the state from then on.
  async function readLegacyAgentStore(): Promise<AgentState | null> {
    const head = (await orca.storage.get(KEYS.agentState)) as { parts?: unknown } | null
    if (!head || typeof head.parts !== 'number') return null
    const parts: string[] = []
    for (let i = 0; i < head.parts; i++) {
      const part = await orca.storage.get(`${KEYS.agentState}.${i}` as AgentPartKey)
      if (typeof part !== 'string') return null
      parts.push(part)
    }
    return unpackState(parts)
  }

  async function deleteLegacyAgentStore(): Promise<void> {
    // Interrupted legacy writes can leave gaps and parts beyond the recorded count,
    // even with no head at all. Only delete numbered parts, then the head last.
    const keys = await orca.storage.keys()
    for (const key of keys) {
      if (/^agentState\.\d+$/.test(key)) await orca.storage.delete(key)
    }
    if (keys.includes(KEYS.agentState)) await orca.storage.delete(KEYS.agentState)
  }

  let legacyAgentCleaned = false
  async function cleanupMigratedState(): Promise<void> {
    if (legacyAgentCleaned) return
    try {
      await deleteLegacyAgentStore()
      legacyAgentCleaned = true
    } catch (e) {
      orca.log(`removing the old saved agent state failed: ${e instanceof Error ? e.message : 'error'}`)
    }
  }

  // A usable file lets us free quota before a potentially long scan. Otherwise migrate
  // the legacy state first. If the write fails, keep serving the legacy state and
  // retry migration on the next load.
  async function readAgentStore(): Promise<AgentState | null> {
    const dir = resolveStateDir()
    const fromFile = await readStateFile(dir)
    if (fromFile) {
      await cleanupMigratedState()
      return fromFile
    }
    const legacy = await readLegacyAgentStore()
    if (!legacy) return null
    try {
      await writeStateFile(dir, legacy)
    } catch (e) {
      orca.log(`agent state migration to its file failed: ${e instanceof Error ? e.message : 'error'}`)
      return legacy
    }
    await cleanupMigratedState()
    return legacy
  }

  // Writes and clears are serialized through one promise chain: a scan saving on progress and a
  // settings change saving (or clearing) at the same moment must not interleave their file
  // writes and legacy-part deletions, and the last call enqueued must be the last to land. The
  // chain itself never rejects -- each failure is swallowed into it so later writes still run --
  // while the promise handed back to each caller carries that caller's own success or failure.
  // Reads stay off the chain: a read during a write sees the old or the new whole file, which
  // the atomic rename in writeStateFile guarantees.
  function enqueueAgentStoreWrite<T>(run: () => Promise<T>): Promise<T> {
    const result = agentStoreChain.then(run)
    agentStoreChain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  // Writes go to the file only; a failure propagates (the caller logs it as a background task
  // failure) rather than falling back to the quota-limited parts. Legacy parts still around
  // after a successful write are migration leftovers and are deleted best-effort.
  function writeAgentStore(st: AgentState): Promise<void> {
    return enqueueAgentStoreWrite(async () => {
      await writeStateFile(resolveStateDir(), st)
      await cleanupMigratedState()
    })
  }

  // Both homes of the state go, whichever fails: a failure to delete the file must not keep the
  // legacy parts (or vice versa), so the file error surfaces only after both were attempted.
  function clearAgentStore(): Promise<void> {
    return enqueueAgentStoreWrite(async () => {
      let failure: unknown
      try {
        await deleteStateFile(resolveStateDir())
      } catch (e) {
        failure = e
      }
      await deleteLegacyAgentStore()
      legacyAgentCleaned = true
      if (failure !== undefined) throw failure
    })
  }

  function loadAgentState(): Promise<AgentState> {
    agentLoad ??= enqueueAgentStoreWrite(readAgentStore).then((stored) => stored ?? emptyState())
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
    const saveScan = async (st: AgentState, force: boolean): Promise<void> => {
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
            await saveScan(st, false)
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
      await saveScan(st, true)
      orca.panels.post('agents.changed', { at: Date.now() })
    })().finally(() => {
      agentScan = null
      // Claude's and OpenCode's limits are asked for apart from the files, so a question waiting on the Keychain never holds up the read.
      refreshLimits(false)
      if (agentAgain) {
        agentAgain = false
        detach(runAgentScan())
      }
    })
    agentScan = run
    return run
  }

  // ---- one state machine behind the two on-demand limits readers ----
  type RefreshOutcome<T> = { ok: true; value: T } | { ok: false; error: string; none?: boolean }
  interface Refresher<T> {
    /** Read now, unless a read is already in flight or one was tried in the last four minutes; `force` skips the throttle. */
    refresh(force: boolean): Promise<void>
    /** Forget what was read and when it was last tried (used when its agent is switched off). */
    forget(): void
    readonly value: T | null
    readonly error: string | null
    /** The last read found nothing to read at all; that is not an error. */
    readonly none: boolean
  }

  /**
   * The machine Claude's and OpenCode Go's limits share: one read in flight at a time, a four-minute throttle,
   * the settings gate before the request and again after it (the switch can flip while the answer is out), a
   * failure kept as a plain-English message, and a panel event when the answer lands. Nothing is saved.
   */
  function makeRefresher<T>(spec: {
    enabled: (s: Settings) => boolean
    fetch: () => Promise<RefreshOutcome<T>>
    /** Keep the last good value when a read fails (Claude's worked-out windows stay) or drop it (Go shows nothing stale). */
    keepValueOnError: boolean
    errorMessage: string
  }): Refresher<T> {
    let value: T | null = null
    let error: string | null = null
    let none = false
    let tried = 0
    let busy: Promise<void> | null = null
    return {
      refresh(force: boolean): Promise<void> {
        if (busy) return busy
        const run = (async () => {
          if (!spec.enabled(await readSettings())) return
          // Ask at most every few minutes, unless the person asked now.
          if (!force && Date.now() - tried < 4 * 60_000) return
          tried = Date.now()
          const r = await spec.fetch()
          // The answer may have come after the switch was turned off.
          if (!spec.enabled(await readSettings())) return
          if (r.ok) {
            value = r.value
            error = null
            none = false
          } else {
            if (!spec.keepValueOnError) value = null
            error = r.none === true ? null : r.error
            none = r.none === true
          }
          orca.panels.post('agents.changed', { at: Date.now() })
        })().catch(() => { error = spec.errorMessage }).finally(() => { busy = null })
        busy = run
        return run
      },
      forget(): void {
        value = null
        error = null
        none = false
        tried = 0
      },
      get value() { return value },
      get error() { return error },
      get none() { return none },
    }
  }

  // Claude's own limits, asked of Anthropic only while the person has said so.
  const claudeLimits = makeRefresher<ClaudeLimits>({
    enabled: (s) => s.claudeUsage,
    keepValueOnError: true,
    errorMessage: "Couldn't read Claude's limits.",
    fetch: async () => {
      const r = await fetchClaudeLimits({ now: Date.now() })
      return r.ok ? { ok: true as const, value: r.limits } : { ok: false as const, error: r.error }
    },
  })

  // OpenCode Go's limits, asked of OpenCode with the sign-in OpenCode keeps on this machine, the way Claude's are.
  const goLimits = makeRefresher<GoUsage>({
    enabled: (s) => s.opencodeUsage,
    keepValueOnError: false,
    errorMessage: "Couldn't read your OpenCode Go limits.",
    fetch: async () => {
      const login = await readOpenCodeLogin(agentRoots().opencode, Date.now())
      if (!login.ok) return { ok: false as const, error: login.error, none: login.none }
      const r = await fetchGoUsage(login.login.token, Date.now())
      return r.ok ? { ok: true as const, value: r.usage } : { ok: false as const, error: r.error, none: r.error.includes('no Go subscription') }
    },
  })

  /** Ask for whichever limits are on; each refresher gates itself on its own setting. */
  const refreshLimits = (force: boolean): void => {
    detach(claudeLimits.refresh(force))
    detach(goLimits.refresh(force))
  }

  /** A setting change: forget the limits of an agent that went off, ask for those that are on. */
  const syncLimits = (settings: Settings): void => {
    if (settings.claudeUsage) detach(claudeLimits.refresh(false))
    else claudeLimits.forget()
    if (settings.opencodeUsage) detach(goLimits.refresh(false))
    else goLimits.forget()
  }

  async function rescheduleAgents(minutes: number): Promise<void> {
    if (agentTimer) clearInterval(agentTimer)
    agentTimer = null
    if (!agentsOn(await readSettings()).length) return
    const handle = setInterval(() => detach(runAgentScan()), minutes * 60_000)
    ;(handle as unknown as { unref?: () => void }).unref?.()
    agentTimer = handle
  }

  // Applications run one at a time, in call order: a panel settings change reaches applyAgentSettings
  // twice (once awaited through applySettings, once detached through onDidChange when the host echoes
  // the change), and the second copy must not return before the first copy's write -- or clear -- has
  // landed, or the caller observes the pre-change file. Like settingsQueue, the chain swallows each
  // failure so later applications still run, while each caller receives its own outcome.
  function applyAgentSettings(): Promise<void> {
    const run = agentApplyChain.then(() => applyAgentSettingsOnce())
    agentApplyChain = run.catch(() => undefined)
    return run
  }

  // Turning one on reads its files; turning one off forgets everything read from them; with both off nothing is kept at all.
  async function applyAgentSettingsOnce(): Promise<void> {
    const settings = await readSettings()
    // Forget the limits of an agent that went off, ask for those that are on (with every agent off, both are forgotten).
    syncLimits(settings)
    if (agentsOn(settings).length === 0) {
      agentEpoch++
      agentLoad = null
      agentError = null
      agentProgress = null
      agentAgain = false
      if (agentTimer) clearInterval(agentTimer)
      agentTimer = null
      await clearAgentStore()
    } else {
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
    const limitsError = settings.claudeUsage ? claudeLimits.error : null
    const go = { error: settings.opencodeUsage ? goLimits.error : null, none: settings.opencodeUsage && goLimits.none }
    const notes = { ...agentNotes }
    if (!on.length) return { enabled, present, scanning: null, scannedAt: null, error: null, agents: [], limitsError, go, notes }
    const st = await loadAgentState()
    const now = Date.now()
    const goUsage = goLimits.value
    const view = (k: AgentKind) =>
      agentView(st, k, now, k === 'claude' ? claudeLimits.value : null, k === 'opencode' && goUsage && settings.opencodeUsage ? goWindows(goUsage, now) : undefined)
    return { enabled, present, scanning: agentScan ? agentProgress ?? { done: 0, total: 0 } : null, scannedAt: st.scannedAt, error: agentError, agents: on.map(view), limitsError, go, notes }
  })

  orca.panels.handle('agents.scan', async () => {
    const settings = await readSettings()
    if (agentsOn(settings).length) detach(runAgentScan())
    refreshLimits(true)
    return { ok: true as const }
  })

  // ---- optional DeepSeek account: balance only; its failures never fail the OpenRouter refresh ----
  let dsEpoch = 0
  let dsWriteTail: Promise<void> = Promise.resolve()
  let deepSeekRuntimeError: { error: string; authFailed: boolean } | null = null

  // Keep each multi-key history update together with account replacement and disconnect.
  // A refresh can be invalidated while fetching, but must not interleave once it starts writing.
  async function withDsWriteLock<T>(run: () => Promise<T>): Promise<T> {
    const previous = dsWriteTail
    let release!: () => void
    dsWriteTail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      return await run()
    } finally {
      release()
    }
  }

  /**
   * Writes one balance reading and everything worked out from it: the balance, its snapshots, the daily
   * records folded from them and the cleared error. `before` is null for a fresh account (a key just
   * saved); otherwise it is the readings already kept. The caller checks the epoch before calling.
   */
  async function persistAccount(account: DeepSeekAccount, now: number, before: DeepSeekState | null): Promise<void> {
    const snapshots = addSnapshots(before?.snapshots ?? [], account, now)
    let days: DsDays
    if (before === null) days = daysFromSnapshots(snapshots)
    else {
      days = before.days
      for (const b of account.balances) days = addToDays(days, [...before.snapshots].reverse().find((s) => s.currency === b.currency), { t: now, currency: b.currency, total: b.total })
    }
    await saveDeepSeekState({ cache: { ...account, at: now }, snapshots, days, meta: { error: null, authFailed: false } })
  }

  async function refreshDeepSeek(): Promise<AccountRefreshResult | null> {
    const key = await orca.secrets.get(DS_KEY)
    if (!key) return null
    const mine = dsEpoch
    let persisting = false
    try {
      const account = await getBalance(key)
      if (mine !== dsEpoch) return null
      const now = Date.now()
      await withDsWriteLock(async () => {
        if (mine !== dsEpoch) return
        persisting = true
        const before = await loadDeepSeekState()
        if (mine !== dsEpoch) return
        await persistAccount(account, now, before)
      })
      if (mine !== dsEpoch) return null
      deepSeekRuntimeError = null
      return { ok: true }
    } catch (e) {
      if (mine !== dsEpoch) return null
      const error = persisting
        ? "Couldn't save DeepSeek data. Your last saved balance is still available."
        : describeDeepSeekError(e)
      const authFailed = !persisting && e instanceof DeepSeekError && e.code === 'unauthorized'
      deepSeekRuntimeError = { error, authFailed }
      orca.log(`deepseek refresh ${persisting ? 'storage' : 'request'} failed: ${persisting ? 'error' : e instanceof DeepSeekError ? e.code : 'error'}`)
      try {
        await withDsWriteLock(async () => {
          if (mine !== dsEpoch) return
          const state = await loadDeepSeekState()
          await saveDeepSeekState({ ...state, meta: { error, authFailed } })
        })
      } catch {
        orca.log('deepseek refresh error state could not be saved')
      }
      if (mine !== dsEpoch) return null
      return { ok: false, error }
    }
  }

  /** What the last DeepSeek read left behind, in the result shape the refresh and the connection test answer with. */
  async function dsRefreshResult(): Promise<RefreshResult> {
    const meta = (await loadDeepSeekState()).meta
    return meta.error ? { ok: false as const, error: meta.error } : { ok: true as const }
  }

  async function deepSeekView(): Promise<DeepSeekView | null> {
    if (!(await orca.secrets.get(DS_KEY))) return null
    const state = await loadDeepSeekState()
    const cache = state.cache
    const snaps = state.snapshots
    const meta = deepSeekRuntimeError ?? state.meta
    const now = Date.now()
    const days = state.days
    return {
      label: await load<string>(KEYS.dsLabel, 'DeepSeek key'),
      available: cache ? cache.available : null,
      balances: (cache?.balances ?? []).map((b) => {
        // One filter and sort of the readings gives all three extras for this balance.
        const extras = balanceExtras(snaps, b.currency, now)
        const daysLeft = extras.burnPerDay && extras.burnPerDay > 0 ? b.total / extras.burnPerDay : null
        return { ...b, burnPerDay: extras.burnPerDay, daysLeft, spentToday: extras.spentToday, history: extras.history, stats: dsStats(days, b.currency, now, b.total, extras.burnPerDay, daysLeft) }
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
    let secretWriteFailed = false
    let label = maskKey(key)
    let now = Date.now()
    try {
      const saved = await withDsWriteLock(async () => {
        const previous = await orca.secrets.get(DS_KEY)
        const sameAccount = previous?.trim() === key
        // Invalidate any refresh already using the old secret before the write starts.
        dsEpoch++
        try {
          await orca.secrets.set(DS_KEY, key)
        } catch (e) {
          secretWriteFailed = true
          throw e
        }
        // Invalidate a refresh that started while the secure store was writing.
        dsEpoch++
        if (!sameAccount) {
          deepSeekRuntimeError = null
          await deleteAccountState(accountDir, DEEPSEEK_STATE_FILE)
          for (const k of DS_STORE) await orca.storage.delete(k)
        }
        now = Date.now()
        await save(KEYS.dsLabel, label)
        const before = sameAccount ? await loadDeepSeekState() : null
        await persistAccount(account, now, before)
        deepSeekRuntimeError = null
        return { now, label }
      })
      now = saved.now
      label = saved.label
    } catch {
      if (secretWriteFailed) return { ok: false as const, error: "Couldn't store the key: Orca has no secure key store here. On Linux, install a keyring service such as gnome-keyring, then try again." }
      throw new Error('Could not persist DeepSeek account history')
    }
    orca.panels.post('report.changed', { at: now })
    return { ok: true as const, label }
  })

  orca.panels.handle('deepseek.test', async () => {
    if (!(await orca.secrets.get(DS_KEY))) return { ok: false as const, error: 'No DeepSeek key saved.' }
    const result = await refreshDeepSeek()
    if (result) return result
    return dsRefreshResult()
  })

  orca.panels.handle('deepseek.clear', async () => {
    dsEpoch++
    deepSeekRuntimeError = null
    await withDsWriteLock(async () => {
      dsEpoch++
      await orca.secrets.delete(DS_KEY)
      await deleteAccountState(accountDir, DEEPSEEK_STATE_FILE)
      for (const k of DS_STORE) await orca.storage.delete(k)
    })
    orca.panels.post('report.changed', { at: Date.now() })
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
    let secretWriteFailed = false
    try {
      await withOpenRouterLock(async () => {
        const previous = await orca.secrets.get(MGMT_KEY)
        epoch++
        // Keep a recoverable copy until the secure store accepts the replacement.
        const backup = previous && previous !== mgmt ? await loadOpenRouterStateUnlocked() : null
        try {
          // Clear old data before exposing the replacement key, including after interrupted cleanup.
          if (previous !== mgmt) {
            await wipeCaches()
            await orca.storage.delete(KEYS.alerts)
          }
          try {
            await orca.secrets.set(MGMT_KEY, mgmt)
          } catch (e) {
            secretWriteFailed = true
            throw e
          }
        } catch (e) {
          if (backup) await saveOpenRouterState(backup)
          throw e
        }
        await save(KEYS.keyLabel, verified.label)
        await save(KEYS.meta, EMPTY_META)
        openRouterRuntimeError = null
      })
    } catch (e) {
      if (secretWriteFailed) return { ok: false as const, error: "Couldn't store the key: Orca has no secure key store here. On Linux, install a keyring service such as gnome-keyring, then try again." }
      throw e
    }
    await refresh()
    await reschedule()
    return verified
  })

  orca.panels.handle('connection.test', async () => {
    const key = await orca.secrets.get(MGMT_KEY)
    if (!key) return { ok: false as const, error: 'No management key configured.' }
    const verified = await verifyKey(key)
    if (verified.ok) await save(KEYS.keyLabel, verified.label)
    return verified
  })

  orca.panels.handle('keys.clear', async () => {
    await withOpenRouterLock(async () => {
      epoch++
      openRouterRuntimeError = null
      await orca.secrets.delete(MGMT_KEY)
      await wipeCaches()
      for (const k of [KEYS.alerts, KEYS.keyLabel] as const) await orca.storage.delete(k)
    })
    await postStatus()
    orca.panels.post('report.changed', { at: Date.now() })
    return { ok: true as const }
  })

  orca.panels.handle('settings.get', () => readSettings())

  async function applySettings(patch: Partial<Settings>): Promise<Settings> {
    const current = await readSettings()
    const next: Settings = { ...current }
    for (const k of NUMBER_SETTING_KEYS) applyNumberSetting(next, k, patch[k])
    for (const k of BOOL_SETTINGS) applyBoolSetting(next, k, patch[k])
    for (const k of ENUM_SETTING_KEYS) applyEnumSetting(next, k, patch[k])
    for (const k of AGENT_USAGE_KEYS) if (typeof patch[k] === 'boolean') next[k] = patch[k]
    const changed = (Object.keys(next) as (keyof Settings)[]).filter((k) => next[k] !== current[k])
    for (const k of changed) await orca.settings.set(k, next[k])
    // Alerts re-arm only when a threshold they depend on changed.
    if (changed.some((k) => ALERT_REARM_KEYS.has(k))) {
      const alerts = await load<Alerts>(KEYS.alerts, EMPTY_ALERTS)
      if (changed.includes('lowBalanceUsd')) { alerts.lowFired = false; alerts.dsLowFired = false }
      if (changed.includes('dailyBudgetUsd')) alerts.budgetFiredDate = null
      if (changed.includes('monthlyBudgetUsd')) alerts.monthlyFiredMonth = null
      await save(KEYS.alerts, alerts)
    }
    if (changed.some(isAgentSetting)) await applyAgentSettings()
    if (changed.length > 0) {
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
    await withOpenRouterLock(async () => {
      const state = await loadOpenRouterStateUnlocked()
      const all = state.keyAgents
      if (label) all[hash] = label
      else delete all[hash]
      await saveOpenRouterState({ ...state, keyAgents: all })
    })
    orca.panels.post('report.changed', { at: Date.now() })
    return { ok: true as const, agent: label || null }
  })

  // An older panel may still ask for a range or a measure it no longer has; it gets the 30-day, cost one rather than an error.
  orca.panels.handle('report.get', ({ range, measure }) => currentReport(isRange(range) ? range : '30d', MEASURES.includes(measure) ? measure : 'cost'))

  orca.panels.handle('export.csv', async ({ range, kind }) => {
    if (!isRange(range) || !EXPORT_KINDS.includes(kind)) {
      throw Object.assign(new Error('Invalid export range or kind.'), { code: 'invalid_params' })
    }
    const settings = await readSettings()
    const report = await currentReport(range, 'cost', settings)
    if (!report) throw new Error('No usage data to export. Connect and refresh first.')
    return reportCsv(report, kind, settings.includeByok)
  })

  orca.panels.handle('refresh', () => refresh())

  orca.settings.onDidChange(({ key }) => {
    // A change made in Orca's own Settings reaches an open panel the same way one made in the panel does.
    orca.panels.post('settings.changed', { at: Date.now() })
    if (key === 'refreshMinutes') detach(reschedule())
    else if (isAgentSetting(key)) detach(applyAgentSettings())
  })
  detach(reschedule())
  // Read the session files on start, if they are being read at all.
  // With both off, nothing from an earlier read is kept.
  detach(readSettings().then((s) => {
    if (!agentsOn(s).length) return clearAgentStore()
    // Claude's limits are asked for right away: the first read of a long history can take a minute.
    refreshLimits(false)
    return runAgentScan()
  }))
  // Refresh on start so the status bar is current, but only when the cache is older than a minute.
  detach(load<Meta>(KEYS.meta, EMPTY_META).then(async (meta) => {
    if (!(await anyAccount())) return
    // With only DeepSeek there is no OpenRouter refresh time, so read it now.
    if (!(await orca.secrets.get(MGMT_KEY)) || meta.lastRefreshAt === null || Date.now() - meta.lastRefreshAt > 60_000) await refresh()
  }))
}

// Optional DeepSeek account: its balance, and a burn rate worked out from balance snapshots.
// DeepSeek's API exposes only the current balance (GET /user/balance), not usage history.
// Errors never carry the API key.

export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'

export type DeepSeekErrorCode = 'unauthorized' | 'rate_limited' | 'server' | 'network' | 'bad_response'

export class DeepSeekError extends Error {
  status: number
  code: DeepSeekErrorCode
  constructor(code: DeepSeekErrorCode, status: number, message: string) {
    super(message)
    this.name = 'DeepSeekError'
    this.code = code
    this.status = status
  }
}

export interface DeepSeekBalance {
  currency: string
  total: number
  granted: number
  toppedUp: number
}

export interface DeepSeekAccount {
  /** DeepSeek's own flag: whether the balance is enough for API calls. */
  available: boolean
  balances: DeepSeekBalance[]
}

/** One balance reading per currency. */
export interface DeepSeekSnapshot {
  t: number
  currency: string
  total: number
}

const TIMEOUT_MS = 15_000
const DAY_MS = 86_400_000
const BURN_WINDOW_DAYS = 7
/** Snapshots older than this are dropped. */
const KEEP_DAYS = 14
/** A burn rate needs at least this much history, or it is too noisy to project from. */
const MIN_SPAN_MS = 12 * 3_600_000

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) ? n : null
}

/** Parses DeepSeek's balance body. Amounts arrive as strings ("110.00"). */
export function parseBalance(body: unknown): DeepSeekAccount {
  const b = body as { is_available?: unknown; balance_infos?: unknown } | null
  if (!b || typeof b.is_available !== 'boolean' || !Array.isArray(b.balance_infos)) {
    throw new DeepSeekError('bad_response', 200, 'DeepSeek /user/balance returned an unexpected body')
  }
  const balances: DeepSeekBalance[] = []
  for (const raw of b.balance_infos as Record<string, unknown>[]) {
    const total = num(raw?.total_balance)
    if (typeof raw?.currency !== 'string' || total === null) continue
    balances.push({ currency: raw.currency, total, granted: num(raw.granted_balance) ?? 0, toppedUp: num(raw.topped_up_balance) ?? 0 })
  }
  return { available: b.is_available, balances }
}

export async function getBalance(key: string, doFetch: typeof fetch = (i, init) => fetch(i, init)): Promise<DeepSeekAccount> {
  let res: Response
  try {
    res = await doFetch(DEEPSEEK_BASE_URL + '/user/balance', {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new DeepSeekError('network', 0, 'Network error contacting DeepSeek')
  }
  if (res.status === 401 || res.status === 403) throw new DeepSeekError('unauthorized', res.status, 'DeepSeek rejected the key')
  if (res.status === 429) throw new DeepSeekError('rate_limited', res.status, 'DeepSeek is rate limiting requests')
  if (res.status >= 500) throw new DeepSeekError('server', res.status, 'DeepSeek had a server error')
  if (!res.ok) throw new DeepSeekError('bad_response', res.status, `DeepSeek responded ${res.status}`)
  let body: unknown
  try {
    body = await res.json()
  } catch {
    throw new DeepSeekError('bad_response', res.status, 'DeepSeek returned an unreadable body')
  }
  return parseBalance(body)
}

export function describeDeepSeekError(e: unknown): string {
  if (!(e instanceof DeepSeekError)) return 'Something went wrong talking to DeepSeek.'
  switch (e.code) {
    case 'unauthorized':
      return 'DeepSeek rejected this key. It may be mistyped or revoked.'
    case 'rate_limited':
      return 'DeepSeek is rate limiting requests. Try again in a minute.'
    case 'server':
      return 'DeepSeek had a problem on its side. Try again shortly.'
    case 'network':
      return "Can't reach DeepSeek. Check your internet connection."
    default:
      return 'DeepSeek sent an unexpected response.'
  }
}

/** Adds this reading (one snapshot per currency) and drops readings older than two weeks. */
export function addSnapshots(prev: DeepSeekSnapshot[], account: DeepSeekAccount, now: number): DeepSeekSnapshot[] {
  const kept = prev.filter((s) => s.t >= now - KEEP_DAYS * DAY_MS && s.t < now)
  return [...kept, ...account.balances.map((b) => ({ t: now, currency: b.currency, total: b.total }))]
}

/**
 * Mean spend per day for one currency over the last 7 days of snapshots: the drops between readings,
 * divided by the time they cover. Rises are top-ups and are ignored. Null with under 12 hours of history.
 */
export function burnPerDay(snapshots: DeepSeekSnapshot[], currency: string, now: number): number | null {
  const pts = snapshots
    .filter((s) => s.currency === currency && s.t >= now - BURN_WINDOW_DAYS * DAY_MS && s.t <= now)
    .sort((a, b) => a.t - b.t)
  if (pts.length < 2) return null
  const span = pts[pts.length - 1].t - pts[0].t
  if (span < MIN_SPAN_MS) return null
  let spent = 0
  for (let i = 1; i < pts.length; i++) spent += Math.max(0, pts[i - 1].total - pts[i].total)
  return spent / (span / DAY_MS)
}

/**
 * What one currency's balance dropped by since `since` (e.g. UTC midnight), ignoring top-ups. The last
 * reading before `since` is the starting point; with no reading before it, spend starts at the first one after.
 */
export function spentSince(snapshots: DeepSeekSnapshot[], currency: string, since: number): number | null {
  const pts = snapshots.filter((s) => s.currency === currency).sort((a, b) => a.t - b.t)
  const before = pts.filter((s) => s.t < since).slice(-1)
  const after = pts.filter((s) => s.t >= since)
  const run = [...before, ...after]
  if (!after.length) return null
  let spent = 0
  for (let i = 1; i < run.length; i++) spent += Math.max(0, run[i - 1].total - run[i].total)
  return spent
}

/** One currency's readings, oldest first, thinned to at most `max` points (always keeping the first and last). */
export function balanceHistory(snapshots: DeepSeekSnapshot[], currency: string, max = 48): { t: number; total: number }[] {
  const pts = snapshots.filter((s) => s.currency === currency).sort((a, b) => a.t - b.t).map((s) => ({ t: s.t, total: s.total }))
  if (pts.length <= max) return pts
  const out: { t: number; total: number }[] = []
  for (let i = 0; i < max; i++) out.push(pts[Math.round((i * (pts.length - 1)) / (max - 1))])
  return out
}

/** What one UTC day looked like for a balance: how much it dropped, and how much was added. */
export interface DsDay { spent: number; toppedUp: number }
/** Per currency, per UTC date ('YYYY-MM-DD'). */
export type DsDays = Record<string, Record<string, DsDay>>

const KEEP_DAY_RECORDS = 120
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000
const dayOf = (t: number): string => new Date(t).toISOString().slice(0, 10)

/**
 * Folds one new reading into the daily records: a drop since the previous reading of that currency counts
 * as spend and a rise as a top-up, both on the day of the new reading. Returns a new object.
 */
export function addToDays(days: DsDays, prev: DeepSeekSnapshot | undefined, cur: DeepSeekSnapshot): DsDays {
  const out: DsDays = { ...days, [cur.currency]: { ...(days[cur.currency] ?? {}) } }
  const byDate = out[cur.currency]
  const date = dayOf(cur.t)
  const row = { ...(byDate[date] ?? { spent: 0, toppedUp: 0 }) }
  if (prev) {
    const delta = cur.total - prev.total
    if (delta < 0) row.spent = r4(row.spent - delta)
    else if (delta > 0) row.toppedUp = r4(row.toppedUp + delta)
  }
  byDate[date] = row
  const dates = Object.keys(byDate).sort()
  for (const d of dates.slice(0, Math.max(0, dates.length - KEEP_DAY_RECORDS))) delete byDate[d]
  return out
}

/** Rebuilds the daily records from stored readings (for accounts tracked before daily records existed). */
export function daysFromSnapshots(snapshots: DeepSeekSnapshot[]): DsDays {
  let days: DsDays = {}
  const last: Record<string, DeepSeekSnapshot> = {}
  for (const s of [...snapshots].sort((a, b) => a.t - b.t)) {
    days = addToDays(days, last[s.currency], s)
    last[s.currency] = s
  }
  return days
}

export interface DsStats {
  spent7d: number | null
  spentMonth: number | null
  toppedUp30d: number
  /** Spend in the rest of the UTC month at the recent rate, added to what is spent already; null without a rate. */
  projectedMonth: number | null
  /** The last 14 UTC days, oldest first, zero where nothing was seen. */
  daily: { date: string; spent: number }[]
  /** The first day any reading was kept for, or null. */
  trackedSince: string | null
  /** The UTC date the balance runs out at the recent rate, or null. */
  runsOutOn: string | null
}

/** Everything that can be worked out from the daily records for one currency. */
export function dsStats(days: DsDays, currency: string, now: number, total: number, burn: number | null, daysLeft: number | null): DsStats {
  const byDate = days[currency] ?? {}
  const dates = Object.keys(byDate).sort()
  const today = dayOf(now)
  const back = (n: number): string => dayOf(now - n * DAY_MS)
  const sumSince = (from: string, f: (d: DsDay) => number): number => r4(dates.filter((d) => d >= from && d <= today).reduce((a, d) => a + f(byDate[d]), 0))
  const month = today.slice(0, 7)
  const spentMonth = r4(dates.filter((d) => d.startsWith(month)).reduce((a, d) => a + byDate[d].spent, 0))
  const dayOfMonth = Number(today.slice(8, 10))
  const dim = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate()
  const daily: { date: string; spent: number }[] = []
  for (let i = 13; i >= 0; i--) {
    const d = back(i)
    daily.push({ date: d, spent: byDate[d]?.spent ?? 0 })
  }
  return {
    spent7d: dates.length ? sumSince(back(6), (d) => d.spent) : null,
    spentMonth: dates.length ? spentMonth : null,
    toppedUp30d: sumSince(back(29), (d) => d.toppedUp),
    projectedMonth: burn != null && dates.length ? r4(spentMonth + burn * (dim - dayOfMonth)) : null,
    daily,
    trackedSince: dates[0] ?? null,
    runsOutOn: daysLeft != null && total > 0 ? dayOf(now + daysLeft * DAY_MS) : null,
  }
}

/** Masks a key for display: its prefix and last four characters only. */
export function maskKey(key: string): string {
  const k = key.trim()
  return k.length <= 10 ? '••••' : `${k.slice(0, 3)}…${k.slice(-4)}`
}

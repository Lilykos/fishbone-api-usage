// Optional DeepSeek account: its balance, and a burn rate worked out from balance snapshots.
// DeepSeek's API exposes only the current balance (GET /user/balance), not usage history.
// Errors never carry the API key.

import { type DeepSeekStats } from '../protocol'
import { periodStart, type Period } from './periods'
import { DAY_MS, daysAgo, daysInMonth, dayRange, utcDay } from './dates'
import { getJson } from './http'
import { round4 } from './util'

const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'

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
const BURN_WINDOW_DAYS = 7
/** Snapshots older than this are dropped. */
const KEEP_DAYS = 14
/** A burn rate needs at least this much history, or it is too noisy to project from. */
const MIN_SPAN_MS = 12 * 3_600_000

const numOrNull = (v: unknown): number | null => {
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
    const total = numOrNull(raw?.total_balance)
    if (typeof raw?.currency !== 'string' || total === null) continue
    balances.push({ currency: raw.currency, total, granted: numOrNull(raw.granted_balance) ?? 0, toppedUp: numOrNull(raw.topped_up_balance) ?? 0 })
  }
  return { available: b.is_available, balances }
}

export async function getBalance(key: string, doFetch: typeof fetch = (i, init) => fetch(i, init)): Promise<DeepSeekAccount> {
  const res = await getJson({ url: DEEPSEEK_BASE_URL + '/user/balance', key, timeoutMs: TIMEOUT_MS, fetch: doFetch })
  if (res.kind === 'network') throw new DeepSeekError('network', 0, 'Network error contacting DeepSeek')
  if (res.kind === 'unreadable') throw new DeepSeekError('bad_response', res.status, 'DeepSeek returned an unreadable body')
  if (res.kind === 'status') {
    if (res.status === 401 || res.status === 403) throw new DeepSeekError('unauthorized', res.status, 'DeepSeek rejected the key')
    if (res.status === 429) throw new DeepSeekError('rate_limited', res.status, 'DeepSeek is rate limiting requests')
    if (res.status >= 500) throw new DeepSeekError('server', res.status, 'DeepSeek had a server error')
    throw new DeepSeekError('bad_response', res.status, `DeepSeek responded ${res.status}`)
  }
  return parseBalance(res.body)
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

/** One balance reading, without its currency: what the drop sums below need. */
interface Reading {
  t: number
  total: number
}

/**
 * One currency's readings, oldest first. The one place snapshots are filtered and sorted; burnPerDay, spentSince
 * and balanceHistory all start from this, so they share one order and one filter.
 */
function pointsFor(snapshots: DeepSeekSnapshot[], currency: string): Reading[] {
  return snapshots
    .filter((s) => s.currency === currency)
    .sort((a, b) => a.t - b.t)
    .map((s) => ({ t: s.t, total: s.total }))
}

/** Total fall between consecutive readings whose later point is in [from, to]; rises are top-ups and count nothing. */
function dropsBetween(pts: Reading[], from: number, to: number): number {
  let spent = 0
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].t < from || pts[i].t > to) continue
    spent += Math.max(0, pts[i - 1].total - pts[i].total)
  }
  return spent
}

/**
 * Mean spend per day for one currency over the last 7 days of readings: the drops between them,
 * divided by the time they cover. Rises are top-ups and are ignored. Null with under 12 hours of history.
 */
function burnOf(pts: Reading[], now: number): number | null {
  const from = now - BURN_WINDOW_DAYS * DAY_MS
  const window = pts.filter((s) => s.t >= from && s.t <= now)
  if (window.length < 2) return null
  const span = window[window.length - 1].t - window[0].t
  if (span < MIN_SPAN_MS) return null
  return dropsBetween(window, from, now) / (span / DAY_MS)
}

/**
 * What one currency's balance dropped by since `since` (e.g. UTC midnight), ignoring top-ups. The last
 * reading before `since` is the starting point; with no reading before it, spend starts at the first one after.
 */
function spentFrom(pts: Reading[], since: number): number | null {
  const after = pts.filter((s) => s.t >= since)
  if (!after.length) return null
  const run = [...pts.filter((s) => s.t < since).slice(-1), ...after]
  return dropsBetween(run, since, Number.POSITIVE_INFINITY)
}

/** Readings thinned to at most `max` points (always keeping the first and last). */
function thinHistory(pts: Reading[], max = 48): { t: number; total: number }[] {
  if (pts.length <= max) return pts
  const out: { t: number; total: number }[] = []
  for (let i = 0; i < max; i++) out.push(pts[Math.round((i * (pts.length - 1)) / (max - 1))])
  return out
}

export function burnPerDay(snapshots: DeepSeekSnapshot[], currency: string, now: number): number | null {
  return burnOf(pointsFor(snapshots, currency), now)
}

export function spentSince(snapshots: DeepSeekSnapshot[], currency: string, since: number): number | null {
  return spentFrom(pointsFor(snapshots, currency), since)
}

/** One currency's readings, oldest first, thinned to at most `max` points (always keeping the first and last). */
export function balanceHistory(snapshots: DeepSeekSnapshot[], currency: string, max = 48): { t: number; total: number }[] {
  return thinHistory(pointsFor(snapshots, currency), max)
}

/**
 * The three things the panel works out from a currency's readings, from one filter and sort of them:
 * the 7-day burn rate, what dropped since UTC midnight, and the thinned history. Exactly what
 * burnPerDay, spentSince and balanceHistory return, without walking the snapshot list three times.
 */
export function balanceExtras(snapshots: DeepSeekSnapshot[], currency: string, now: number): {
  burnPerDay: number | null
  spentToday: number | null
  history: { t: number; total: number }[]
} {
  const pts = pointsFor(snapshots, currency)
  const midnight = Date.parse(utcDay(now) + 'T00:00:00Z')
  return { burnPerDay: burnOf(pts, now), spentToday: spentFrom(pts, midnight), history: thinHistory(pts) }
}

/** What one UTC day looked like for a balance: how much it dropped, and how much was added. */
export interface DsDay { spent: number; toppedUp: number }
/** Per currency, per UTC date ('YYYY-MM-DD'). */
export type DsDays = Record<string, Record<string, DsDay>>

const KEEP_DAY_RECORDS = 120

/**
 * Folds one new reading into the daily records: a drop since the previous reading of that currency counts
 * as spend and a rise as a top-up, both on the day of the new reading. Returns a new object.
 */
export function addToDays(days: DsDays, prev: DeepSeekSnapshot | undefined, cur: DeepSeekSnapshot): DsDays {
  const out: DsDays = { ...days, [cur.currency]: { ...(days[cur.currency] ?? {}) } }
  const byDate = out[cur.currency]
  const date = utcDay(cur.t)
  const row = { ...(byDate[date] ?? { spent: 0, toppedUp: 0 }) }
  if (prev) {
    const delta = cur.total - prev.total
    if (delta < 0) row.spent = round4(row.spent - delta)
    else if (delta > 0) row.toppedUp = round4(row.toppedUp + delta)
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

type DsStats = DeepSeekStats

/** Everything that can be worked out from the daily records for one currency. */
export function dsStats(days: DsDays, currency: string, now: number, total: number, burn: number | null, daysLeft: number | null): DsStats {
  const byDate = days[currency] ?? {}
  const today = utcDay(now)
  const dates = Object.keys(byDate).filter((d) => d <= today).sort()
  const sumSince = (from: string, f: (d: DsDay) => number): number => round4(dates.filter((d) => d >= from && d <= today).reduce((a, d) => a + f(byDate[d]), 0))
  // DeepSeek's `all` policy is its retained daily records: the first retained day, never a lifetime bound.
  const spentIn = (p: Period): number | null => {
    if (!dates.length) return null
    const from = periodStart(p, today, dates[0]) ?? dates[0]
    return sumSince(from, (d) => d.spent)
  }
  const monthFrom = periodStart('month', today) ?? today
  const spentMonth = round4(dates.filter((d) => d >= monthFrom && d <= today).reduce((a, d) => a + byDate[d].spent, 0))
  const dayOfMonth = Number(today.slice(8, 10))
  const monthDays = daysInMonth(today)
  // Every retained day from the first record (or the last 14 days, if that is longer), zero-filled, so the
  // panel can draw any period it is asked for from the same days the period figures add up.
  const daily: { date: string; spent: number }[] = []
  const first = dates[0] && dates[0] < daysAgo(now, 13) ? dates[0] : daysAgo(now, 13)
  for (const d of dayRange(first, today)) daily.push({ date: d, spent: byDate[d]?.spent ?? 0 })
  return {
    spent7d: spentIn('7d'),
    spent30d: spentIn('30d'),
    spentAll: spentIn('all'),
    spentMonth: dates.length ? spentMonth : null,
    toppedUp30d: sumSince(periodStart('30d', today) ?? today, (d) => d.toppedUp),
    projectedMonth: burn != null && dates.length ? round4(spentMonth + burn * (monthDays - dayOfMonth)) : null,
    daily,
    trackedSince: dates[0] ?? null,
    runsOutOn: daysLeft != null && total > 0 ? utcDay(now + daysLeft * DAY_MS) : null,
  }
}

/** Masks a key for display: its prefix and last four characters only. */
export function maskKey(key: string): string {
  const k = key.trim()
  return k.length <= 10 ? '••••' : `${k.slice(0, 3)}…${k.slice(-4)}`
}

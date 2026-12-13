// Pure report builder: /activity rows and key totals in, the Report contract out. No I/O.
// All dates are UTC 'YYYY-MM-DD'. "Today" is the UTC date of `now`; rows are only ever completed days.

import { DAY_MS, addDays, dayRange, daysInMonth, monthStart, utcDay } from './dates'
import { PERIODS, periodStart, rollingDays } from './periods'
import {
  type Balance,
  type DailyBar,
  type DayRow,
  type KeyInfo,
  type Measure,
  type Range,
  type Ranked,
  type Report,
  type ReportKey,
  type Tiles,
  type TokenMix,
} from '../protocol'

interface ReportInput {
  rows: DayRow[]
  keys: KeyInfo[]
  /** Per-key /activity rows keyed by key hash (completed days only). */
  keyRows: Record<string, DayRow[]>
  credits: { totalCredits: number; totalUsage: number }
  snapshots: { t: number; totalUsage: number; totalCredits: number }[]
  now: number
  range: Range
  measure: Measure
  includeByok: boolean
  monthlyBudgetUsd?: number
  stale: Report['stale']
  observedAt?: number | null
}

const BURN_DAYS = 7

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

const strOr = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)

export const isRange = (v: unknown): v is Range => PERIODS.includes(v as Range)

/**
 * The first UTC day a range covers, today included, from the shared window table. `all` has no window start here:
 * the report's All is a lifetime lower bound, so it keeps null (csv.ts uses the heatmap's first day instead).
 */
export const rangeStart = (range: Range, today: string): string | null => periodStart(range, today)

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function normalizeActivity(apiRows: any[]): DayRow[] {
  return (apiRows ?? []).map((r) => ({
    date: strOr(r?.date).slice(0, 10),
    model: strOr(r?.model, strOr(r?.model_permaslug)),
    endpoint: strOr(r?.endpoint_id),
    usage: num(r?.usage),
    byokUsage: num(r?.byok_usage_inference),
    requests: num(r?.requests),
    prompt: num(r?.prompt_tokens),
    completion: num(r?.completion_tokens),
    reasoning: num(r?.reasoning_tokens),
    cached: num(r?.cached_tokens),
  }))
}

export function normalizeKeys(apiKeys: any[]): KeyInfo[] {
  return (apiKeys ?? []).map((k) => ({
    hash: strOr(k?.hash),
    name: strOr(k?.name),
    label: strOr(k?.label),
    disabled: k?.disabled === true,
    limit: k?.limit == null ? null : num(k.limit),
    limitRemaining: k?.limit_remaining == null ? null : num(k.limit_remaining),
    usage: num(k?.usage),
    usageDaily: num(k?.usage_daily),
    usageWeekly: num(k?.usage_weekly),
    usageMonthly: num(k?.usage_monthly),
    byokUsage: num(k?.byok_usage),
    byokUsageDaily: num(k?.byok_usage_daily),
    byokUsageWeekly: num(k?.byok_usage_weekly),
    byokUsageMonthly: num(k?.byok_usage_monthly),
    limitReset: ['daily', 'weekly', 'monthly'].includes(k?.limit_reset) ? k.limit_reset : null,
    includeByokInLimit: k?.include_byok_in_limit === true,
    expiresAt: typeof k?.expires_at === 'string' && Number.isFinite(Date.parse(k.expires_at)) ? k.expires_at : null,
    lastUsedAt: typeof k?.last_used_at === 'string' ? k.last_used_at : null,
  }))
}

/** Cost of one row in USD; BYOK spend is included only when asked for. */
export function rowCost(row: DayRow, includeByok: boolean): number {
  return includeByok ? row.usage + row.byokUsage : row.usage
}

export function todaySpend(keys: KeyInfo[], includeByok: boolean): number {
  return keys.reduce((sum, k) => sum + k.usageDaily + (includeByok ? k.byokUsageDaily ?? 0 : 0), 0)
}

function keyHealth(k: KeyInfo, now: number): ReportKey['health'] {
  const expires = k.expiresAt ? Date.parse(k.expiresAt) : NaN
  const expiry = expires <= now ? 'expired' : expires <= now + 7 * DAY_MS ? 'expiring' : null
  if (k.limit === null) return { expiry, limit: null, usedFraction: null }
  const usage = k.limitReset === 'daily' ? k.usageDaily : k.limitReset === 'weekly' ? k.usageWeekly : k.limitReset === 'monthly' ? k.usageMonthly : k.usage
  const byok = k.limitReset === 'daily' ? k.byokUsageDaily : k.limitReset === 'weekly' ? k.byokUsageWeekly : k.limitReset === 'monthly' ? k.byokUsageMonthly : k.byokUsage
  const remaining = k.limitRemaining ?? k.limit - usage - (k.includeByokInLimit ? byok ?? 0 : 0)
  const usedFraction = k.limit > 0 ? Math.min(1, Math.max(0, 1 - remaining / k.limit)) : 1
  return { expiry, limit: k.limit === 0 || remaining <= 0 ? 'exhausted' : usedFraction >= 0.9 ? 'near' : null, usedFraction }
}

/** The active measure for one row: cost in USD, or prompt + completion tokens. */
function valueOf(row: DayRow, measure: Measure, includeByok: boolean): number {
  return measure === 'cost' ? rowCost(row, includeByok) : row.prompt + row.completion
}

/** Completed UTC days only (never today), limited to the range. */
export function filterRows(rows: DayRow[], range: Range, now: number): DayRow[] {
  const today = utcDay(now)
  const from = rangeStart(range, today)
  return rows.filter(
    (r) =>
      !!r.date &&
      r.date < today &&
      (from === null || r.date >= from)
  )
}

/** Totals over every row a fold counted. */
interface FoldTotals {
  /** rowCost: usage, plus BYOK usage when it is counted. */
  cost: number
  /** Raw row.usage, never BYOK: what the burn rate divides. */
  usage: number
  requests: number
  prompt: number
  completion: number
  reasoning: number
  cached: number
}

/** One UTC day's slice of a fold. */
interface DayFold {
  cost: number
  usage: number
  /** prompt + completion. */
  tokens: number
  /** The active measure's total for the day: cost, or prompt + completion. */
  measure: number
  mix: TokenMix
  /** Value in the active measure per model, in the order the day's rows gave them. */
  byModel: Map<string, number>
}

/** One model's slice of a fold. */
interface ModelFold {
  cost: number
  requests: number
  prompt: number
  completion: number
  reasoning: number
  cached: number
}

/** One model's value on one day, in the two currencies the report needs from it. */
interface ModelDayFold {
  cost: number
  measure: number
}

/**
 * Everything one pass over a set of rows gives: totals, per-day slices, per-model slices, and per-model-per-day
 * values. Every figure buildReport needs below is a sum over these maps, so no caller scans rows again.
 * Maps (not plain objects) keep model names like `__proto__` safe.
 */
interface RowsFold {
  totals: FoldTotals
  byDate: Map<string, DayFold>
  byModel: Map<string, ModelFold>
  byModelDay: Map<string, Map<string, ModelDayFold>>
}

/**
 * The one fold. `include` is the set's filter (scope, range and the completed-day rule all live there), so the
 * `scoped` and `history` sets each get their own fold through this same helper and are never merged: their
 * exclusions differ, and today's exclusion is load-bearing. `measure` and `includeByok` pick the two values a row
 * contributes. The shape is RowsFold above: totals, byDate, byModel, byModelDay.
 *
 * Figures derived from the per-day slices add day subtotals rather than rows one by one, so a total can differ
 * from the old row-by-row sum in the last floating-point bit; every rounded figure the panel shows is identical.
 */
function foldRows(rows: DayRow[], include: (r: DayRow) => boolean, measure: Measure, includeByok: boolean): RowsFold {
  const fold: RowsFold = {
    totals: { cost: 0, usage: 0, requests: 0, prompt: 0, completion: 0, reasoning: 0, cached: 0 },
    byDate: new Map(),
    byModel: new Map(),
    byModelDay: new Map(),
  }
  for (const r of rows) {
    if (!include(r)) continue
    const cost = rowCost(r, includeByok)
    const value = valueOf(r, measure, includeByok)

    const totals = fold.totals
    totals.cost += cost
    totals.usage += r.usage
    totals.requests += r.requests
    totals.prompt += r.prompt
    totals.completion += r.completion
    totals.reasoning += r.reasoning
    totals.cached += r.cached

    let day = fold.byDate.get(r.date)
    if (!day) {
      day = { cost: 0, usage: 0, tokens: 0, measure: 0, mix: { cachedPrompt: 0, uncachedPrompt: 0, completion: 0, reasoning: 0 }, byModel: new Map() }
      fold.byDate.set(r.date, day)
    }
    day.cost += cost
    day.usage += r.usage
    day.tokens += r.prompt + r.completion
    day.measure += value
    day.mix.cachedPrompt += r.cached
    day.mix.uncachedPrompt += Math.max(0, r.prompt - r.cached)
    day.mix.completion += r.completion
    day.mix.reasoning += r.reasoning
    day.byModel.set(r.model, (day.byModel.get(r.model) ?? 0) + value)

    let model = fold.byModel.get(r.model)
    if (!model) {
      model = { cost: 0, requests: 0, prompt: 0, completion: 0, reasoning: 0, cached: 0 }
      fold.byModel.set(r.model, model)
    }
    model.cost += cost
    model.requests += r.requests
    model.prompt += r.prompt
    model.completion += r.completion
    model.reasoning += r.reasoning
    model.cached += r.cached

    let modelDays = fold.byModelDay.get(r.model)
    if (!modelDays) {
      modelDays = new Map()
      fold.byModelDay.set(r.model, modelDays)
    }
    const modelDay = modelDays.get(r.date)
    if (modelDay) {
      modelDay.cost += cost
      modelDay.measure += value
    } else {
      modelDays.set(r.date, { cost, measure: value })
    }
  }
  return fold
}

/** The earliest day in a fold's byDate, or null when it is empty. */
function firstDate(byDate: Map<string, DayFold>): string | null {
  let first: string | null = null
  for (const d of byDate.keys()) if (first === null || d < first) first = d
  return first
}

/** The drawer's model list: fold totals ranked by the active measure, with each model's daily series. */
function rankedModels(fold: RowsFold, days: string[], measure: Measure, previous: Map<string, number> | null): Ranked[] {
  const measured = (e: Ranked): number => (measure === 'cost' ? e.cost : e.prompt + e.completion)
  const out: Ranked[] = []
  for (const [name, m] of fold.byModel) {
    const mTokens = (m.prompt + m.completion) / 1e6
    out.push({
      name,
      cost: m.cost,
      previousCost: previous === null ? null : previous.get(name) ?? 0,
      requests: m.requests,
      prompt: m.prompt,
      completion: m.completion,
      reasoning: m.reasoning,
      cached: m.cached,
      costPerMTok: mTokens > 0 ? m.cost / mTokens : null,
      series: days.map((d) => fold.byModelDay.get(name)?.get(d)?.measure ?? 0),
    })
  }
  return out.sort((a, b) => measured(b) - measured(a) || byName(a.name, b.name))
}

/** True when a key could have spend in the last ~30 days, so its /activity is worth fetching. */
export function keyMayHaveRecentActivity(k: KeyInfo, now: number): boolean {
  return k.usage + (k.byokUsage ?? 0) > 0 && k.lastUsedAt !== null && Date.parse(k.lastUsedAt) >= now - 32 * DAY_MS
}

export function buildReport(input: ReportInput): Report {
  const { rows, keys, keyRows, credits, snapshots, now, range, measure, includeByok, stale } = input
  const observedAt = input.observedAt ?? null
  const today = utcDay(now)
  const todayAvailable = observedAt !== null && utcDay(observedAt) === today
  const yesterday = addDays(today, -1)
  const inc = includeByok
  const from = rangeStart(range, today)

  // Two folds over the same rows, never one merged set: `scoped` is the range's completed days (tiles, bars,
  // models), `history` is every completed day (heatmap, burn, month, periods). Today is excluded from both, and
  // each fold applies that rule itself.
  const scoped = foldRows(rows, (r) => !!r.date && r.date < today && (from === null || r.date >= from), measure, inc)
  const history = foldRows(rows, (r) => !!r.date && r.date < today, measure, inc)

  // Tiles: spend and token counts come from scoped rows; "today" comes from key totals only.
  const totals = scoped.totals
  const tiles: Omit<Tiles, 'monthToDate' | 'monthProjected' | 'periods'> = {
    spend: totals.cost,
    today: todayAvailable ? todaySpend(keys, inc) : null,
    tokensIn: totals.prompt,
    tokensOut: totals.completion,
    reasoning: totals.reasoning,
    requests: totals.requests,
    avgCostPerRequest: totals.requests > 0 ? totals.cost / totals.requests : null,
    cacheHitRate: totals.prompt > 0 ? totals.cached / totals.prompt : null,
  }

  // Daily bars: one per completed UTC day in the range, zero-filled, then today's from key totals.
  const firstStored = firstDate(history.byDate)
  const startDay = rangeStart(range, today) ?? firstStored
  const days: string[] = startDay !== null ? dayRange(startDay, yesterday) : []

  const emptyMix = (): TokenMix => ({ cachedPrompt: 0, uncachedPrompt: 0, completion: 0, reasoning: 0 })
  const daily: DailyBar[] = days.map((d) => {
    const day = scoped.byDate.get(d)
    return day
      ? { date: d, total: day.measure, byModel: Object.fromEntries(day.byModel), mix: day.mix, partial: false }
      : { date: d, total: 0, byModel: {}, mix: emptyMix(), partial: false }
  })
  if (measure === 'cost' && tiles.today !== null) {
    daily.push({ date: today, total: tiles.today, byModel: {}, mix: emptyMix(), partial: true })
  }

  // Token mix for the range.
  const mix = {
    cachedPrompt: totals.cached,
    uncachedPrompt: Math.max(0, totals.prompt - totals.cached),
    completion: totals.completion,
    reasoning: totals.reasoning,
  }

  // Heatmap: daily cost over all completed history, ignoring range.
  // /activity has no rows for idle days, but the calendar places cells by position: fill every day.
  const heatmap: Report['heatmap'] = []
  if (firstStored !== null) {
    for (const d of dayRange(firstStored, yesterday)) {
      const day = history.byDate.get(d)
      heatmap.push({ date: d, cost: day?.cost ?? 0, tokens: day?.tokens ?? 0 })
    }
  }

  // Intraday: today's credit-balance snapshots.
  const intraday = snapshots
    .filter((s) => utcDay(s.t) === today)
    .sort((a, b) => a.t - b.t)
    .map((s) => ({ t: s.t, remaining: s.totalCredits - s.totalUsage }))

  const historyDays =
    firstStored === null
      ? 0
      : Math.max(0, Math.round((Date.parse(yesterday + 'T00:00:00Z') - Date.parse(firstStored + 'T00:00:00Z')) / DAY_MS) + 1)

  // Like for like: the range's completed days against as many completed days just before them. Today is
  // left out of both, since it is only part of a day.
  const n = rollingDays(range)
  const full = n === null ? null : n - 1
  const previousStart = full === null || startDay === null ? null : addDays(startDay, -full)
  const canCompare = previousStart !== null && firstStored !== null && firstStored <= previousStart
  let previous = 0
  const previousModels = new Map<string, number>()
  if (canCompare) {
    for (const [d, day] of history.byDate) if (d >= previousStart! && d < startDay!) previous += day.cost
    for (const [name, modelDays] of history.byModelDay) {
      let cost = 0
      for (const [d, modelDay] of modelDays) if (d >= previousStart! && d < startDay!) cost += modelDay.cost
      previousModels.set(name, cost)
    }
  }
  const comparison = canCompare ? {
    days: full!, current: totals.cost, previous,
    changePercent: previous > 0 ? (totals.cost - previous) / previous * 100 : totals.cost > 0 ? null : 0,
  } : null

  // Balance: burn is the mean daily spend over the last 7 completed days, ignoring the range.
  const remaining = credits.totalCredits - credits.totalUsage
  let burnPerDay: number | null = null
  let recentSpendPerDay: number | null = null
  if (rows.length > 0) {
    const burnFrom = addDays(today, -BURN_DAYS)
    let usage = 0
    let spend = 0
    for (const [d, day] of history.byDate) if (d >= burnFrom) {
      usage += day.usage
      spend += day.cost
    }
    burnPerDay = usage / BURN_DAYS
    recentSpendPerDay = spend / BURN_DAYS
  }
  const balance: Balance = {
    remaining,
    burnPerDay,
    daysLeft: burnPerDay !== null && burnPerDay > 0 ? remaining / burnPerDay : null,
  }

  // Per-model daily series (completed days only) for the drawer sparkline, ranked by the active measure.
  const models = rankedModels(scoped, days, measure, canCompare ? previousModels : null)

  // This month so far (UTC calendar month) and where it lands at the recent daily rate.
  const monthFirst = monthStart(today)
  let monthToDate: number | null = tiles.today
  if (monthToDate !== null) for (const [d, day] of history.byDate) if (d >= monthFirst) monthToDate += day.cost
  const dayOfMonth = Number(today.slice(8, 10))
  const monthDays = daysInMonth(today)
  // Spend per period: today from key totals, then completed days from the shared window table. Neither
  // current key totals nor retained activity alone necessarily covers the lifetime of every key, so All is
  // a lower bound: the report's `all` policy is lifetime, not a start day (periodStart('all') is null).
  const sinceStart = (from: string | null): number | null => {
    if (tiles.today === null) return null
    let sum = tiles.today
    for (const [d, day] of history.byDate) if (from === null || d >= from) sum += day.cost
    return sum
  }
  const periods = Object.fromEntries(PERIODS.map((p): [Range, number | null] => {
    if (p === 'today') return [p, tiles.today]
    if (p === 'month') return [p, monthToDate]
    if (p === 'all') return [p, Math.max(keys.reduce((a, k) => a + k.usage + (inc ? k.byokUsage ?? 0 : 0), 0), history.totals.cost + (tiles.today ?? 0))]
    return [p, sinceStart(periodStart(p, today))]
  })) as Tiles['periods']
  const monthProjected = recentSpendPerDay === null || monthToDate === null ? null : monthToDate + recentSpendPerDay * (monthDays - dayOfMonth)

  return {
    generatedAt: now,
    observedAt,
    range,
    measure,
    balance,
    tiles: { ...tiles, monthToDate, periods, monthProjected },
    monthlyBudgetUsd: input.monthlyBudgetUsd ?? 0,
    comparison,
    daily,
    models,
    keys: keys.map((k): ReportKey => {
      // Each range counts today too, from the key's own daily total, like the period figures.
      const keyToday = todayAvailable ? k.usageDaily + (inc ? k.byokUsageDaily ?? 0 : 0) : null
      const spendIn = (rg: Range): number | null => {
        if (rg === 'all') return k.usage + (inc ? k.byokUsage ?? 0 : 0)
        if (rg === 'today') return keyToday
        if (keyToday === null) return null
        if (keyRows[k.hash]) return filterRows(keyRows[k.hash], rg, now).reduce((s, r) => s + rowCost(r, inc), keyToday)
        return keyMayHaveRecentActivity(k, now) ? null : keyToday
      }
      const spendByRange = Object.fromEntries(PERIODS.map((rg) => [rg, spendIn(rg)])) as Record<Range, number | null>
      return { ...k, agent: null, spend: spendByRange[range], spendByRange, health: keyHealth(k, now) }
    }),
    mix,
    heatmap,
    intraday,
    historyDays,
    stale: stale ? { ...stale } : null,
  }
}

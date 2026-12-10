// The one aggregation engine for a harness's retained days. Both views of that data call it once:
// harnessInsights publishes it as-is, and agentView derives its legacy fields from the same fold.
//
// The figures use the stored days' semantics. OpenCode, OMP and Pi write down the cost of each message, so their
// recorded cost is used as it stands. Claude and Codex have no recorded cost, so their tokens are priced at the
// API list price; tokens of a model with no list price stay visible as `unpriced` and are left out of `cost`.
// A tokens-only harness (Antigravity) is never priced at all: every token is unpriced and its models order by tokens.
// Days are UTC days. A day after `today` never counts, and every range includes today.
//
// Every cost is accumulated from the same per-row price, never by repricing aggregated tokens: with small
// per-day costs the two round differently over many days (see rowCost and addRow).
import { AGENTS, REPORTED, type AgentKind } from './agent-registry'
import { PRICES, type Price } from './prices'
import { utcDay } from './dates'
import { round4 } from './util'
import { PERIODS, periodStart } from './periods'
import {
  INSIGHT_PERIODS,
  PERIOD_TO_INSIGHT,
  type HarnessInsights,
  type InsightDay,
  type InsightModel,
  type InsightPeriod,
  type InsightTotals,
  type PeriodInsight,
} from '../protocol'

// The stored-day shapes and the pricing primitives the fold is built on. These lived in agents.ts until T19,
// where they closed an agents <-> agent-fold runtime cycle; they are this module's input domain, so they now
// live below both consumers (agents.ts re-exports them, so existing importers keep working).
export interface Tokens {
  /** Input tokens that were not served from the cache. */
  input: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  /** Output tokens, reasoning included. */
  output: number
}
export interface DayModel extends Tokens {
  /** Messages (Claude, OpenCode, OMP, Pi) or usage updates (Codex) counted. */
  n: number
  /** The cost the agent wrote down itself (OpenCode, OMP, Pi), in dollars. */
  c?: number
  /** The part of `c` that went through an OpenRouter or DeepSeek key, and is so already in that account's spend. */
  v?: number
}
/** UTC date -> model -> totals. */
export type AgentDays = Record<string, Record<string, DayModel>>

/** "anthropic/claude-opus-4-1-20250805[1m]" and "claude-opus-4-1" are the same model. */
export function normalizeModel(raw: string): string {
  return raw.trim().toLowerCase().replace(/^[a-z_]+\//, '').replace(/\[[^\]]*\]$/, '').replace(/@.*$/, '').replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')
}

/** The list price of a model, or null when it has none. A trailing variant such as "-high" falls back to the base model. */
export function priceOf(model: string): Price | null {
  let name = normalizeModel(model)
  for (let i = 0; i < 3 && name; i++) {
    const hit = PRICES[name]
    if (hit) return hit
    const cut = name.lastIndexOf('-')
    if (cut < 0) break
    name = name.slice(0, cut)
  }
  return null
}

export const sumTokens = (t: Tokens): number => t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output
export const costOf = (t: Tokens, p: Price): number => round4((t.input * p[0] + t.output * p[1] + t.cacheRead * p[2] + t.cacheWrite5m * p[3] + t.cacheWrite1h * p[4]) / 1e6)

const isoDay = /^\d{4}-\d{2}-\d{2}$/

const emptyTotals = (): InsightTotals => ({ cost: 0, tokens: 0, unpriced: 0, via: 0 })

/** The cost of one stored day/model row, and how many of its tokens no price covered. */
function rowCost(reported: boolean, tokensOnly: boolean, model: string, row: DayModel): { cost: number; unpriced: number } {
  const tokens = sumTokens(row)
  if (reported) return { cost: row.c ?? 0, unpriced: 0 }
  // A tokens-only harness (Antigravity) is never priced, even when a model name happens to list a price:
  // its tokens are all unpriced, so model order falls to tokens alone.
  if (tokensOnly) return { cost: 0, unpriced: tokens }
  const price = priceOf(model)
  return price ? { cost: costOf(row, price), unpriced: 0 } : { cost: 0, unpriced: tokens }
}

interface ModelAcc extends Tokens {
  /** Cost accumulated from the same per-row costs the range totals use, before final rounding. */
  c: number
  /** Recorded via-account cost, before rounding. */
  v: number
  /** Tokens of this model that no price covered. */
  u: number
}

const addRow = (a: ModelAcc, row: DayModel, cost: number, via: number): void => {
  a.input += row.input
  a.cacheRead += row.cacheRead
  a.cacheWrite5m += row.cacheWrite5m
  a.cacheWrite1h += row.cacheWrite1h
  a.output += row.output
  a.c += cost
  a.v += via
}

interface PeriodAcc {
  totals: InsightTotals
  models: Map<string, ModelAcc>
}

/** Turn one period's accumulators into its wire shape: rounded totals, sorted models and their shares. */
function finishPeriod(from: string, to: string, acc: PeriodAcc, reported: boolean, tokensOnly: boolean): PeriodInsight {
  const rows: InsightModel[] = [...acc.models].map(([model, a]) => {
    if (reported) return { model, cost: round4(a.c), tokens: sumTokens(a), unpriced: 0, via: round4(a.v), share: 0 }
    // Tokens-only models report a null cost like unpriced ones, whatever the price list knows their name by.
    return { model, cost: !tokensOnly && priceOf(model) ? round4(a.c) : null, tokens: sumTokens(a), unpriced: a.u, via: 0, share: 0 }
  })
  const priced = rows.reduce((sum, r) => sum + (r.cost ?? 0), 0) || 1
  for (const r of rows) r.share = r.cost == null ? 0 : r.cost / priced
  rows.sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.tokens - a.tokens || a.model.localeCompare(b.model))
  return {
    from,
    to,
    cost: round4(acc.totals.cost),
    tokens: acc.totals.tokens,
    unpriced: acc.totals.unpriced,
    via: round4(acc.totals.via),
    models: rows,
    unpricedModels: rows.filter((r) => r.cost == null).map((r) => r.model),
  }
}

/**
 * The trends and model breakdown for one harness's retained days, in one pass over the stored rows.
 *
 * The per-day totals and the per-model-per-period aggregates are built together, so the model costs are the
 * sum of exactly the per-row costs the period totals add. `trackedSince` comes from the retained days
 * themselves; `all` therefore covers every day not after `today`. `today`, `last7d` and `last30d` include
 * today (7 days are today and the six before it; 30 are today and the twenty-nine before it), `month` runs
 * from the first of the current UTC month through today. There is no file or transcript access.
 */
export function foldAgentDays(days: AgentDays, kind: AgentKind, now: number): HarnessInsights {
  const today = utcDay(now)
  const reported = REPORTED.includes(kind)
  const tokensOnly = AGENTS.some((a) => a.id === kind && a.kind === 'tokens-only')

  // One accumulator for every range, plus one for every retained day. A day is bucketed into each range whose
  // start it is on or after, so the rows are read once regardless of how many ranges the caller asks about.
  const periods = Object.fromEntries(
    INSIGHT_PERIODS.map((key) => [key, { totals: emptyTotals(), models: new Map<string, ModelAcc>() }]),
  ) as Record<InsightPeriod, PeriodAcc>
  // `all` is every retained day, so its start is only known once the days are seen; the other four are fixed.
  const starts = PERIODS.map((p) => [PERIOD_TO_INSIGHT[p], periodStart(p, today)] as const)
  const byDate = new Map<string, InsightTotals>()

  for (const [date, models] of Object.entries(days)) {
    if (!isoDay.test(date) || date > today) continue
    const dayTotals = byDate.get(date) ?? emptyTotals()
    const inPeriod = starts.filter(([, from]) => from === null || date >= from).map(([key]) => key)
    for (const [model, row] of Object.entries(models)) {
      const { cost, unpriced } = rowCost(reported, tokensOnly, model, row)
      const via = reported ? row.v ?? 0 : 0
      const tokens = sumTokens(row)
      dayTotals.cost += cost
      dayTotals.tokens += tokens
      dayTotals.unpriced += unpriced
      dayTotals.via += via
      const key = reported ? model : normalizeModel(model)
      for (const periodKey of inPeriod) {
        const bucket = periods[periodKey]
        bucket.totals.cost += cost
        bucket.totals.tokens += tokens
        bucket.totals.unpriced += unpriced
        bucket.totals.via += via
        let a = bucket.models.get(key)
        if (!a) {
          a = { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, c: 0, v: 0, u: 0 }
          bucket.models.set(key, a)
        }
        addRow(a, row, cost, via)
        a.u += unpriced
      }
    }
    byDate.set(date, dayTotals)
  }

  const daily: InsightDay[] = [...byDate]
    .map(([date, t]) => ({ date, cost: round4(t.cost), tokens: t.tokens, unpriced: t.unpriced, via: round4(t.via) }))
    .sort((a, b) => a.date.localeCompare(b.date))
  const trackedSince = daily[0]?.date ?? null
  const trackedThrough = daily[daily.length - 1]?.date ?? null
  const fromOf = (key: InsightPeriod): string =>
    key === 'all' ? trackedSince ?? today : (starts.find(([k]) => k === key)?.[1] ?? today)

  return {
    kind,
    today,
    trackedSince,
    trackedThrough,
    days: daily.length,
    periods: Object.fromEntries(
      INSIGHT_PERIODS.map((key) => [key, finishPeriod(fromOf(key), today, periods[key], reported, tokensOnly)]),
    ) as Record<InsightPeriod, PeriodInsight>,
    daily,
  }
}

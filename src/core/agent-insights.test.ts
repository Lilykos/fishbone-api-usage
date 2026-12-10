import { assert, test } from 'orca/testing'
import { INSIGHT_PERIODS, harnessInsights } from './agent-insights'
import type { AgentDays, DayModel, Tokens } from './agents'
import { NOW } from '../../tests/helpers'

const million = { input: 1e6 }
const row = (over: Partial<Tokens> & { n?: number; c?: number; v?: number } = {}): DayModel => ({
  input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 1, ...over,
})
const close = (a: number, b: number, eps = 1e-9): boolean => Math.abs(a - b) <= eps
const dates = (days: AgentDays): string[] => Object.keys(days)

test('the five ranges include today and stop exactly at their boundaries', () => {
  const days: AgentDays = {}
  for (const date of ['2026-12-05', '2026-11-30', '2026-11-29', '2026-11-28', '2026-11-06', '2026-11-05', '2026-11-01']) {
    days[date] = { 'claude-sonnet-5-5': row(million) } // $2 each
  }
  const r = harnessInsights(days, 'claude', NOW)
  assert.equal(r.today, '2026-12-05')
  assert.equal(r.trackedSince, '2026-11-01')
  assert.equal(r.trackedThrough, '2026-12-05')
  assert.equal(r.days, 7)

  assert.deepEqual([r.periods.today.from, r.periods.today.to], ['2026-12-05', '2026-12-05'])
  assert.equal(r.periods.today.cost, 2)

  // Today and the six before it: 29 Nov is in, 28 Nov is out.
  assert.deepEqual([r.periods.last7d.from, r.periods.last7d.to], ['2026-11-29', '2026-12-05'])
  assert.equal(r.periods.last7d.cost, 6)

  // Today and the twenty-nine before it: 6 Nov is in, 5 Nov is out.
  assert.deepEqual([r.periods.last30d.from, r.periods.last30d.to], ['2026-11-06', '2026-12-05'])
  assert.equal(r.periods.last30d.cost, 10)

  // The UTC month starts on the first, so November is out even though it is only days ago.
  assert.deepEqual([r.periods.month.from, r.periods.month.to], ['2026-12-01', '2026-12-05'])
  assert.equal(r.periods.month.cost, 2)

  assert.deepEqual([r.periods.all.from, r.periods.all.to], ['2026-11-01', '2026-12-05'])
  assert.equal(r.periods.all.cost, 14)
  assert.deepEqual(r.daily.map((d) => d.date), dates(days).sort())
})

test('future days never count, and a state with only future days is empty', () => {
  const days: AgentDays = {
    '2027-01-01': { 'claude-sonnet-5-5': row(million) },
    '2026-12-06': { 'future-model': row({ input: 1e9 }) },
    '2026-12-05': { 'claude-sonnet-5-5': row(million) },
    'not-a-date': { 'claude-sonnet-5-5': row(million) },
  }
  const r = harnessInsights(days, 'claude', NOW)
  assert.equal(r.today, '2026-12-05')
  assert.equal(r.trackedSince, '2026-12-05')
  assert.equal(r.trackedThrough, '2026-12-05')
  assert.equal(r.days, 1)
  assert.deepEqual(r.daily.map((d) => d.date), ['2026-12-05'])
  assert.equal(r.periods.all.cost, 2)
  assert.equal(r.periods.all.tokens, 1e6)
  assert.deepEqual(r.periods.all.models.map((m) => m.model), ['claude-sonnet-5-5'])
  assert.equal(r.daily[0].cost, 2)

  const future = harnessInsights({ '2026-12-06': { 'claude-sonnet-5-5': row(million) } }, 'claude', NOW)
  assert.equal(future.trackedSince, null)
  assert.equal(future.trackedThrough, null)
  assert.equal(future.days, 0)
  assert.deepEqual(future.daily, [])
  assert.equal(future.periods.all.cost, 0)
  assert.deepEqual(future.periods.all.models, [])
})

test('recorded harnesses use their own cost for OpenCode, OMP and Pi, not list prices', () => {
  const days: AgentDays = {
    '2026-12-05': {
      'claude-sonnet-5-5': row({ input: 1e6, output: 1e6, c: 0.5, v: 0.2 }),
      'free-model': row({ input: 1e6, c: 0 }),
      'no-cost': row({ input: 100 }),
    },
  }
  for (const kind of ['opencode', 'omp', 'pi'] as const) {
    const r = harnessInsights(days, kind, NOW)
    const t = r.periods.today
    // List price would be $12; the harness's own $0.50 is what counts.
    assert.equal(t.cost, 0.5)
    assert.equal(t.via, 0.2)
    assert.equal(t.unpriced, 0)
    assert.equal(t.tokens, 3_000_100)
    assert.equal(r.periods.all.cost, 0.5)
    assert.equal(r.daily[0].via, 0.2)
    assert.deepEqual(t.unpricedModels, [])

    const sonnet = t.models.find((m) => m.model === 'claude-sonnet-5-5')
    assert.equal(sonnet?.cost, 0.5)
    assert.equal(sonnet?.tokens, 2e6)
    assert.equal(sonnet?.via, 0.2)
    assert.equal(sonnet?.share, 1)
    assert.equal(t.models.find((m) => m.model === 'free-model')?.cost, 0)
    assert.equal(t.models.find((m) => m.model === 'no-cost')?.cost, 0)
  }
})

test('estimated harnesses price known models, group variants and keep unknown tokens unpriced', () => {
  const claude: AgentDays = {
    '2026-12-05': {
      'claude-sonnet-5-5': row({ input: 1e6, output: 1e6 }), // 2 + 10
      'anthropic/claude-sonnet-5-5-20260101[1m]': row(million), // 2, same model
      'mystery-model': row({ input: 500 }),
    },
  }
  const c = harnessInsights(claude, 'claude', NOW).periods.today
  assert.equal(c.cost, 14)
  assert.equal(c.tokens, 3_000_500)
  assert.equal(c.unpriced, 500)
  assert.equal(c.via, 0)
  assert.deepEqual(c.models.map((m) => m.model), ['claude-sonnet-5-5', 'mystery-model'])
  const sonnet = c.models[0]
  assert.equal(sonnet.cost, 14)
  assert.equal(sonnet.tokens, 3e6)
  assert.equal(sonnet.share, 1)
  const unknown = c.models[1]
  assert.equal(unknown.cost, null)
  assert.equal(unknown.tokens, 500)
  assert.equal(unknown.unpriced, 500)
  assert.equal(unknown.share, 0)
  assert.deepEqual(c.unpricedModels, ['mystery-model'])

  const codex: AgentDays = { '2026-12-05': { 'gpt-6.1-terra': row({ input: 1e6, output: 1e6 }) } }
  assert.equal(harnessInsights(codex, 'codex', NOW).periods.today.cost, 6)

  // A variant with no price of its own falls back to its base model's list price.
  const variant: AgentDays = { '2026-12-05': { 'gpt-6.1-terra-high': row(million) } }
  const v = harnessInsights(variant, 'codex', NOW).periods.today
  assert.equal(v.cost, 1)
  assert.equal(v.unpriced, 0)
})

test('a tokens-only harness is never priced by model name, so its models order by tokens', () => {
  const days: AgentDays = {
    '2026-12-05': {
      // A priceable name must not leak dollars into a tokens-only harness (claude-opus-4-5 lists at $5/M input).
      'claude-opus-4-5': row({ input: 1e6 }),
      'antigravity-model-1527': row({ input: 2e6 }),
    },
  }
  const r = harnessInsights(days, 'antigravity', NOW)
  const t = r.periods.today
  assert.equal(t.cost, 0)
  assert.equal(t.unpriced, 3e6)
  assert.equal(t.tokens, 3e6)
  assert.deepEqual(t.models.map((m) => m.model), ['antigravity-model-1527', 'claude-opus-4-5'])
  for (const m of t.models) {
    assert.equal(m.cost, null, 'a tokens-only model has no cost, like an unpriced one')
    assert.equal(m.unpriced, m.tokens)
  }
  assert.equal(r.periods.all.cost, 0)
  assert.equal(r.periods.all.unpriced, 3e6)
  assert.equal(r.daily[0].cost, 0)
  assert.equal(r.daily[0].unpriced, 3e6)
})

test('daily rows are sparse, ordered and add up to the all-retained totals', () => {
  const days: AgentDays = {
    '2026-12-05': { 'claude-sonnet-5-5': row(million) },
    '2026-11-20': { 'mystery-model': row({ input: 500 }) },
    '2026-12-03': { 'claude-sonnet-5-5': row(million) },
  }
  const r = harnessInsights(days, 'claude', NOW)
  assert.deepEqual(r.daily.map((d) => d.date), ['2026-11-20', '2026-12-03', '2026-12-05'])
  assert.equal(r.daily.find((d) => d.date === '2026-12-04'), undefined)
  assert.equal(r.periods.all.cost, 4)
  assert.equal(r.periods.all.unpriced, 500)
  assert.equal(r.daily.reduce((sum, d) => sum + d.cost, 0), r.periods.all.cost)
  assert.equal(r.periods.all.models.reduce((sum, m) => sum + (m.cost ?? 0), 0), r.periods.all.cost)
  assert.equal(r.daily.reduce((sum, d) => sum + d.tokens, 0), r.periods.all.tokens)
  assert.equal(r.periods.all.models.reduce((sum, m) => sum + m.tokens, 0), r.periods.all.tokens)
  // The unknown day is outside the last 7 days, so its tokens no longer weigh in.
  assert.equal(r.periods.last7d.cost, 4)
  assert.equal(r.periods.last7d.unpriced, 0)
})

test('an empty state has no history but still has honest range boundaries', () => {
  const r = harnessInsights({}, 'omp', NOW)
  assert.equal(r.today, '2026-12-05')
  assert.equal(r.trackedSince, null)
  assert.equal(r.trackedThrough, null)
  assert.equal(r.days, 0)
  assert.deepEqual(r.daily, [])
  for (const p of INSIGHT_PERIODS) {
    const period = r.periods[p]
    assert.equal(period.cost, 0)
    assert.equal(period.tokens, 0)
    assert.equal(period.unpriced, 0)
    assert.equal(period.via, 0)
    assert.deepEqual(period.models, [])
    assert.deepEqual(period.unpricedModels, [])
  }
  assert.deepEqual([r.periods.today.from, r.periods.today.to], ['2026-12-05', '2026-12-05'])
  assert.deepEqual([r.periods.last7d.from, r.periods.last7d.to], ['2026-11-29', '2026-12-05'])
  assert.deepEqual([r.periods.month.from, r.periods.month.to], ['2026-12-01', '2026-12-05'])
  assert.deepEqual([r.periods.all.from, r.periods.all.to], ['2026-12-05', '2026-12-05'])
})

test('trackedThrough is the last day with recorded usage and later idle days are normal', () => {
  const days: AgentDays = {
    '2026-12-07': { 'future-model': row({ input: 1e9 }) },
    '2026-12-03': { 'claude-sonnet-5-5': row(million) },
  }
  const r = harnessInsights(days, 'claude', NOW)
  assert.equal(r.today, '2026-12-05')
  assert.equal(r.trackedSince, '2026-12-03')
  assert.equal(r.trackedThrough, '2026-12-03')
  assert.equal(r.periods.today.cost, 0)
  assert.equal(r.periods.last7d.cost, 2)
  assert.deepEqual([r.periods.all.from, r.periods.all.to], ['2026-12-03', '2026-12-05'])
  assert.deepEqual(r.periods.all.models.map((m) => m.model), ['claude-sonnet-5-5'])
})

test('this month restarts on 1 January in UTC while the other ranges carry December', () => {
  const now = Date.parse('2027-01-01T00:00:00Z')
  const days: AgentDays = {
    '2026-12-31': { 'claude-sonnet-5-5': row(million) },
    '2027-01-01': { 'claude-sonnet-5-5': row(million) },
  }
  const r = harnessInsights(days, 'claude', now)
  assert.equal(r.today, '2027-01-01')
  assert.deepEqual([r.periods.month.from, r.periods.month.to], ['2027-01-01', '2027-01-01'])
  assert.equal(r.periods.month.cost, 2)
  assert.deepEqual([r.periods.last7d.from, r.periods.last7d.to], ['2026-12-26', '2027-01-01'])
  assert.equal(r.periods.last7d.cost, 4)
  assert.deepEqual([r.periods.all.from, r.periods.all.to], ['2026-12-31', '2027-01-01'])
  assert.equal(r.periods.all.cost, 4)
})

test('the model breakdown keeps every model and shares sum to the priced total', () => {
  const priced: [string, number][] = [
    ['gpt-4.1', 2],
    ['gpt-4.1-mini', 0.4],
    ['gpt-4.1-nano', 0.1],
    ['gpt-4o', 2.5],
    ['gpt-4o-mini', 0.15],
    ['gpt-5', 1.25],
    ['gpt-5-mini', 0.25],
    ['gpt-5-nano', 0.05],
  ]
  const days: AgentDays = { '2026-12-05': Object.fromEntries(priced.map(([model]) => [model, row(million)])) }
  const p = harnessInsights(days, 'codex', NOW).periods.all
  // AgentView caps at six; a breakdown must not.
  assert.equal(p.models.length, 8)
  assert.deepEqual(p.models.map((m) => m.model), ['gpt-4o', 'gpt-4.1', 'gpt-5', 'gpt-4.1-mini', 'gpt-5-mini', 'gpt-4o-mini', 'gpt-4.1-nano', 'gpt-5-nano'])
  assert.deepEqual(p.models.map((m) => m.cost), [2.5, 2, 1.25, 0.4, 0.25, 0.15, 0.1, 0.05])
  assert.ok(close(p.cost, 6.7))
  assert.ok(close(p.models.reduce((sum, m) => sum + m.share, 0), 1))
  assert.deepEqual(p.unpricedModels, [])
})

test('model costs are the same per-day rounded costs the period totals add', () => {
  const days: AgentDays = {
    '2026-12-05': { 'gpt-6.1-terra': row({ output: 10 }), 'claude-sonnet-5-5': row({ output: 10 }) },
    '2026-12-04': { 'gpt-6.1-terra': row({ output: 10 }), 'claude-sonnet-5-5': row({ output: 10 }) },
  }
  const r = harnessInsights(days, 'claude', NOW)
  const p = r.periods.last7d
  // Each day/model costs $0.0001 after costOf's four-decimal rounding. Repricing the two days of
  // terra output (20 tokens at $5/M = $0.0001) once would halve that model and break the sum.
  assert.equal(p.cost, 0.0004)
  assert.equal(p.models.length, 2)
  assert.equal(p.models.find((m) => m.model === 'gpt-6.1-terra')?.cost, 0.0002)
  assert.equal(p.models.find((m) => m.model === 'claude-sonnet-5-5')?.cost, 0.0002)
  assert.equal(p.models.reduce((sum, m) => sum + (m.cost ?? 0), 0), p.cost)
  assert.equal(r.periods.all.models.reduce((sum, m) => sum + (m.cost ?? 0), 0), r.periods.all.cost)
  assert.equal(r.periods.today.models.reduce((sum, m) => sum + (m.cost ?? 0), 0), r.periods.today.cost)
  assert.equal(r.daily.reduce((sum, d) => sum + d.cost, 0), r.periods.all.cost)
})

test('the UTC calendar day of now does not move the ranges within that day', () => {
  const days: AgentDays = { '2026-12-05': { 'claude-sonnet-5-5': row(million) } }
  const early = harnessInsights(days, 'claude', Date.parse('2026-12-05T00:00:00Z'))
  const late = harnessInsights(days, 'claude', Date.parse('2026-12-05T23:59:59.999Z'))
  for (const r of [early, late]) {
    assert.equal(r.today, '2026-12-05')
    assert.deepEqual([r.periods.last7d.from, r.periods.last7d.to], ['2026-11-29', '2026-12-05'])
    assert.deepEqual([r.periods.month.from, r.periods.month.to], ['2026-12-01', '2026-12-05'])
    assert.equal(r.periods.today.cost, 2)
  }
})

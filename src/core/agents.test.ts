import { assert, test } from 'orca/testing'
import { Seen, addEvent, agentView, claudeWindow, codexStep, codexWindows, costOf, emptyState, forgetAgent, hash32, packState, pathKey, unpackState, normalizeModel, parseClaude, priceOf, prune, type FileState } from './agents'

const NOW = Date.parse('2026-12-05T12:00:00Z')
const H = 3_600_000

const claudeLine = (over: Record<string, unknown> = {}, usage: Record<string, unknown> = {}) => ({
  type: 'assistant', timestamp: '2026-12-05T10:20:00Z', requestId: 'req_1',
  message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 }, ...usage } },
  ...over,
})

test('model names are matched across dates, channels and variants', () => {
  assert.equal(normalizeModel('anthropic/claude-opus-5-5-20260101[1m]'), 'claude-opus-5-5')
  assert.deepEqual(priceOf('claude-sonnet-5-5'), [2, 10, 0.1, 2.5, 4])
  assert.deepEqual(priceOf('claude-sonnet-5-5-20260301'), priceOf('claude-sonnet-5-5'))
  assert.deepEqual(priceOf('gpt-6.1-terra-high'), priceOf('gpt-6.1-terra'))
  assert.equal(priceOf('some-unknown-model'), null)
})

test('cost is tokens times list price, with cache reads and both cache writes priced apart', () => {
  const million = { input: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, output: 1e6 }
  assert.equal(costOf(million, [2, 10, 0.1, 2.5, 4]), 18.6)
})

test('a Claude line gives its tokens, splitting cache writes by lifetime', () => {
  const e = parseClaude(claudeLine())
  assert.deepEqual(e?.tokens, { input: 10, cacheRead: 1000, cacheWrite5m: 100, cacheWrite1h: 200, output: 20 })
  assert.equal(e?.date, '2026-12-05')
  assert.equal(e?.model, 'claude-sonnet-5-5')
  // Without the split, every cache write counts as a 5-minute one.
  assert.deepEqual(parseClaude(claudeLine({}, { cache_creation: undefined }))?.tokens.cacheWrite5m, 300)
})

test('lines without usage, from other speakers, or from synthetic models are skipped', () => {
  assert.equal(parseClaude({ type: 'user', timestamp: '2026-12-05T10:00:00Z', message: { usage: { input_tokens: 5 } } }), null)
  assert.equal(parseClaude({ type: 'assistant', timestamp: '2026-12-05T10:00:00Z', message: { model: '<synthetic>', usage: { input_tokens: 5 } } }), null)
  assert.equal(parseClaude({ type: 'assistant', timestamp: '2026-12-05T10:00:00Z', message: { model: 'claude-opus-5-5' } }), null)
  assert.equal(parseClaude(null), null)
})

test('the same message on several lines has one key, so it can be counted once', () => {
  const a = parseClaude(claudeLine()), b = parseClaude(claudeLine())
  assert.equal(a?.key, b?.key)
  assert.notEqual(a?.key, parseClaude(claudeLine({ requestId: 'req_2' }))?.key)
  const seen = new Seen([])
  assert.equal(seen.has(a!.key!, a!.t), false)
  assert.equal(seen.has(b!.key!, b!.t), true)
})

test('remembered message hashes are dropped after three days', () => {
  const seen = new Seen([])
  seen.has(1, NOW - 80 * H)
  seen.has(2, NOW - 2 * H)
  assert.deepEqual(seen.flat(NOW), [2, Math.floor((NOW - 2 * H) / H)])
})

const codex = (st: FileState, type: string, payload: Record<string, unknown>, ts = '2026-12-05T09:00:00Z') => codexStep(st, { type, timestamp: ts, payload })
const count = (total: Record<string, number>, rl?: Record<string, unknown>) => ({ type: 'token_count', info: { total_token_usage: total }, ...(rl ? { rate_limits: rl } : {}) })

test('Codex usage is the growth of its running totals, cached input priced apart', () => {
  const st: FileState = { k: 'codex', o: 0 }
  codex(st, 'turn_context', { model: 'gpt-6.1-terra' })
  const first = codex(st, 'event_msg', count({ input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 }), '2026-12-05T09:01:00Z')
  assert.deepEqual(first.event?.tokens, { input: 400, cacheRead: 600, cacheWrite5m: 0, cacheWrite1h: 0, output: 50 })
  assert.equal(first.event?.model, 'gpt-6.1-terra')
  const second = codex(st, 'event_msg', count({ input_tokens: 1500, cached_input_tokens: 900, output_tokens: 80 }), '2026-12-05T09:02:00Z')
  assert.deepEqual(second.event?.tokens, { input: 200, cacheRead: 300, cacheWrite5m: 0, cacheWrite1h: 0, output: 30 })
  // The same totals again add nothing; a counter that went down is a restart, not negative usage.
  assert.equal(codex(st, 'event_msg', count({ input_tokens: 1500, cached_input_tokens: 900, output_tokens: 80 }), '2026-12-05T09:03:00Z').event, null)
  assert.equal(codex(st, 'event_msg', count({ input_tokens: 100, cached_input_tokens: 0, output_tokens: 5 }), '2026-12-05T09:04:00Z').event, null)
  assert.equal(codex(st, 'event_msg', count({ input_tokens: 300, cached_input_tokens: 0, output_tokens: 15 }), '2026-12-05T09:05:00Z').event?.tokens.input, 200)
})

test('Codex limit reports are read with their reset times', () => {
  const st: FileState = { k: 'codex', o: 0 }
  const rl = { plan_type: 'plus', primary: { used_percent: 34, window_minutes: 300, resets_at: 1796445647 }, secondary: { used_percent: 18, window_minutes: 10080, resets_at: 1796897736 } }
  const step = codex(st, 'event_msg', { type: 'token_count', info: null, rate_limits: rl })
  assert.equal(step.event, null)
  assert.deepEqual(step.limits?.primary, { p: 34, m: 300, r: 1796445647 })
  assert.equal(step.limits?.plan, 'plus')
})

test('a Codex window that has ended shows no percent, one still running shows its reset', () => {
  const limits = { t: NOW - H, plan: 'plus', primary: { p: 34, m: 300, r: Math.floor(NOW / 1000) + 3600 }, secondary: { p: 18, m: 10080, r: Math.floor(NOW / 1000) - 60 } }
  const [five, week] = codexWindows(limits, NOW)
  assert.equal(five.usedPercent, 34)
  assert.equal(five.resetsAt, NOW + 3_600_000)
  assert.equal(five.inferred, false)
  assert.equal(week.active, false)
  assert.equal(week.usedPercent, null)
  assert.deepEqual(codexWindows(null, NOW), [])
})

const minute = (iso: string) => Math.floor(Date.parse(iso) / 60_000)

test('the Claude 5-hour window opens at the first message after the last one ended, on the hour', () => {
  const recent: [number, number, number][] = [[minute('2026-12-05T10:20:00Z'), 1.5, 100], [minute('2026-12-05T10:50:00Z'), 0.5, 50], [minute('2026-12-05T14:30:00Z'), 2, 80]]
  const w = claudeWindow(recent, Date.parse('2026-12-05T14:40:00Z'))
  assert.equal(w.active, true)
  assert.equal(w.resetsAt, Date.parse('2026-12-05T15:00:00Z'))
  assert.equal(w.cost, 4)
  assert.equal(w.inferred, true)
  // A message after the window ended starts a new one.
  const next = claudeWindow([...recent, [minute('2026-12-05T16:10:00Z'), 1, 10]], Date.parse('2026-12-05T17:00:00Z'))
  assert.equal(next.resetsAt, Date.parse('2026-12-05T21:00:00Z'))
  assert.equal(next.cost, 1)
  // With the last window over and nothing since, none is running.
  const idle = claudeWindow(recent, Date.parse('2026-12-05T18:00:00Z'))
  assert.equal(idle.active, false)
  assert.equal(idle.resetsAt, null)
})

test('the view adds up today, the month and the models, and says which tokens it could not price', () => {
  const st = emptyState()
  const ev = (iso: string, model: string, tokens: Partial<Record<'input' | 'output', number>>) => ({ t: Date.parse(iso), date: iso.slice(0, 10), model, tokens: { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, ...tokens }, key: null })
  addEvent(st, 'claude', ev('2026-12-05T08:00:00Z', 'claude-sonnet-5-5', { input: 1e6, output: 1e6 })) // 2 + 10
  addEvent(st, 'claude', ev('2026-12-01T08:00:00Z', 'claude-sonnet-5-5', { input: 1e6 })) // 2
  addEvent(st, 'claude', ev('2026-11-20T08:00:00Z', 'claude-sonnet-5-5', { input: 1e6 })) // 2, last month
  addEvent(st, 'claude', ev('2026-12-05T09:00:00Z', 'mystery-model', { input: 500 }))
  const v = agentView(st, 'claude', NOW)
  assert.equal(v.today.cost, 12)
  assert.equal(v.today.unpriced, 500)
  assert.equal(v.month.cost, 14)
  assert.equal(v.last7d.cost, 14)
  assert.equal(v.last30d.cost, 16) // 20 Nov is 15 days back: in
  assert.equal(v.all.cost, 16)
  assert.equal(v.all.tokens, v.last30d.tokens)
  assert.equal(v.daily.at(-1)?.cost, 12)
  assert.equal(v.models[0].model, 'claude-sonnet-5-5')
  assert.deepEqual(v.unpricedModels, ['mystery-model'])
  assert.equal(v.trackedSince, '2026-11-20')
  assert.equal(v.hasData, true)
  assert.equal(agentView(emptyState(), 'codex', NOW).hasData, false)
})

test('pruning drops old days and minutes', () => {
  const st = emptyState()
  addEvent(st, 'claude', { t: NOW - 200 * 24 * H, date: '2026-05-19', model: 'claude-sonnet-5-5', tokens: { input: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }, key: null })
  addEvent(st, 'claude', { t: NOW - H, date: '2026-12-05', model: 'claude-sonnet-5-5', tokens: { input: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }, key: null })
  prune(st, NOW)
  assert.deepEqual(Object.keys(st.days.claude), ['2026-12-05'])
  assert.equal(st.recent.length, 1)
})

test('hashing is stable', () => {
  assert.equal(hash32('abc'), hash32('abc'))
  assert.notEqual(hash32('abc'), hash32('abd'))
})

test('forgetting one agent leaves the other as it was', () => {
  const st = emptyState()
  const ev = (model: string) => ({ t: NOW - H, date: '2026-12-05', model, tokens: { input: 1e6, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }, key: 7 })
  addEvent(st, 'claude', ev('claude-sonnet-5-5'))
  addEvent(st, 'codex', ev('gpt-6.1-terra'))
  st.files['/c.jsonl'] = { k: 'claude', o: 10 }
  st.files['/x.jsonl'] = { k: 'codex', o: 20 }
  st.limits = { t: NOW, plan: 'plus', primary: null, secondary: null }
  assert.equal(forgetAgent(st, 'claude'), true)
  assert.equal(agentView(st, 'claude', NOW).hasData, false)
  assert.deepEqual(st.recent, [])
  assert.deepEqual(Object.keys(st.files), ['/x.jsonl'])
  assert.equal(agentView(st, 'codex', NOW).today.cost, 1)
  assert.notEqual(st.limits, null)
  assert.equal(forgetAgent(st, 'codex'), true)
  assert.equal(st.limits, null)
  assert.deepEqual(st.files, {})
  assert.equal(forgetAgent(st, 'codex'), false)
})

test('a big state is saved in pieces that each fit in what Orca keeps, and comes back whole', () => {
  const st = emptyState()
  // Far more session files than anyone has: with full paths this was over 600 KB.
  for (let i = 0; i < 6000; i++) st.files[pathKey(`/Users/someone/.claude/projects/-Users-someone-code-project-${i % 40}/${i}-aaaa-bbbb-cccc-dddddddddddd.jsonl`)] = { k: i % 3 ? 'claude' : 'codex', o: 1_000_000 + i, p: [i, i, i] }
  const parts = packState(st)
  assert.ok(parts.length > 1)
  // Quotes are escaped when a piece is saved, so measure what is saved.
  for (const p of parts) assert.ok(JSON.stringify(p).length < 262_144 / 1.2)
  assert.deepEqual(unpackState(parts), st)
  assert.equal(unpackState(parts.slice(1)), null)
  assert.equal(unpackState([]), null)
})

test('file keys differ for different paths and stay short', () => {
  assert.notEqual(pathKey('/a/b/1.jsonl'), pathKey('/a/b/2.jsonl'))
  assert.equal(pathKey('/a/b/1.jsonl'), pathKey('/a/b/1.jsonl'))
  assert.ok(pathKey('/Users/someone/.claude/projects/p/abc.jsonl').length <= 16)
})

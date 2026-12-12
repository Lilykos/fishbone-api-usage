import { assert, test } from 'orca/testing'
import { Seen, addEvent, agentView, claudeWindow, codexStep, codexWindows, costOf, emptyState, forgetAgent, hash32, packState, pathKey, unpackState, normalizeModel, parseClaude, parsePi, priceOf, prune, seenEpoch, seenKey, sumTokens, type AgentState, type FileState } from './agents'
import { harnessInsights } from './agent-insights'
import { daysAgo } from './dates'
import { NOW, claudeLine as sharedClaudeLine } from '../../tests/helpers'

const H = 3_600_000

// This suite's Claude line: 10 input, 20 output, a 300-token cache write split 100/200, overridable per test.
const claudeLine = (over: Parameters<typeof sharedClaudeLine>[0] = {}, usage?: Record<string, unknown>) =>
  sharedClaudeLine({ input: 10, output: 20, cacheRead: 1000, cacheWrite5m: 100, cacheWrite1h: 200, requestId: 'req_1', ...over, ...(usage ? { usage } : {}) })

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

test('agentView model costs are the per-row sums insights publishes, not a repriced aggregate', () => {
  // Twelve days of 10 output tokens of a $5/M model: each day costs $0.00005, which costOf rounds to $0.0001.
  // Pricing the 120-token aggregate instead would give $0.0006, so the two engines used to disagree.
  const st = emptyState()
  for (let i = 0; i < 12; i++) {
    const date = daysAgo(NOW, i)
    st.days.claude[date] = {
      'gpt-6.1-terra': { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 10, n: 1 },
      'claude-sonnet-5-5': { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 10, n: 1 },
      'mystery-model': { input: 7, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 1 },
    }
  }
  const v = agentView(st, 'claude', NOW)
  const ins = harnessInsights(st.days.claude, 'claude', NOW)
  // Before the one fold, terra's model cost here was 0.0006 against insights' 0.0012.
  assert.equal(v.models.find((m) => m.model === 'gpt-6.1-terra')?.cost, 0.0012)
  for (const m of v.models) {
    const same = ins.periods.last30d.models.find((x) => x.model === m.model)
    assert.equal(m.cost, same?.cost)
    assert.equal(m.tokens, same?.tokens)
    assert.equal(m.share, same?.share)
  }
  // The legacy spends and daily rows come from the same fold as the insights periods.
  for (const [legacy, insight] of [['today', 'today'], ['last7d', 'last7d'], ['last30d', 'last30d'], ['month', 'month'], ['all', 'all']] as const) {
    assert.deepEqual(v[legacy], { cost: ins.periods[insight].cost, tokens: ins.periods[insight].tokens, unpriced: ins.periods[insight].unpriced, via: ins.periods[insight].via })
  }
  const retained = new Map(ins.daily.map((d) => [d.date, d]))
  for (const d of v.daily) {
    const hit = retained.get(d.date)
    assert.equal(d.cost, hit?.cost ?? 0)
    assert.equal(d.tokens, hit?.tokens ?? 0)
  }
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
  // Forgetting Pi leaves Codex and its windows alone.
  addEvent(st, 'pi', ev('gpt-5.6-terra'))
  st.files['/p.jsonl'] = { k: 'pi', o: 30 }
  assert.equal(forgetAgent(st, 'pi'), true)
  assert.equal(agentView(st, 'pi', NOW).hasData, false)
  assert.notEqual(st.limits, null)
  assert.equal(forgetAgent(st, 'codex'), true)
  assert.equal(st.limits, null)
  assert.deepEqual(st.files, {})
  assert.equal(forgetAgent(st, 'codex'), false)
})

test('forgetting a harness moves only its own dedup generation and keeps the shared hashes', () => {
  const st = emptyState()
  const hour = Math.floor(NOW / H)
  st.seen = [123, hour, 456, hour]
  const seenBefore = [...st.seen]
  const ev = (model: string) => ({ t: NOW - H, date: '2026-12-05', model, tokens: { input: 1e6, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }, key: 7 })
  addEvent(st, 'claude', ev('claude-sonnet-5-5'))
  addEvent(st, 'omp', ev('gpt-5.6-terra'))
  addEvent(st, 'opencode', ev('kimi-k3'))
  st.files['/c.jsonl'] = { k: 'claude', o: 1 }
  st.files['/o.jsonl'] = { k: 'omp', o: 1 }
  st.files['/k.db'] = { k: 'opencode', o: 1 }
  assert.equal(forgetAgent(st, 'claude'), true)
  assert.deepEqual(st.seen, seenBefore, 'the hashes every other harness relies on are kept')
  assert.equal(seenEpoch(st, 'claude'), 1)
  assert.equal(seenEpoch(st, 'omp'), 0)
  // Generation zero is the old key; only the forgotten harness gets a new identity.
  assert.equal(seenKey('claude', 7, 0), 7)
  assert.notEqual(seenKey('claude', 7, seenEpoch(st, 'claude')), 7)
  assert.equal(seenKey('omp', 7, seenEpoch(st, 'omp')), 7)
  assert.equal(forgetAgent(st, 'omp'), true)
  assert.equal(forgetAgent(st, 'opencode'), true)
  assert.deepEqual(st.seen, seenBefore)
  assert.equal(seenEpoch(st, 'claude'), 1)
  assert.equal(seenEpoch(st, 'omp'), 1)
  assert.equal(seenEpoch(st, 'opencode'), 1)
  assert.equal(seenEpoch(st, 'pi'), 0)
  // A persisted state from before generations existed reads as generation zero, so its old hashes match.
  const old = emptyState()
  delete (old as unknown as Record<string, unknown>).seenEpochs
  assert.equal(seenEpoch(old, 'pi'), 0)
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

const salvageFixture = (): AgentState => {
  const st = emptyState()
  addEvent(st, 'claude', { t: NOW - H, date: '2026-12-05', model: 'claude-sonnet-5-5', tokens: { input: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 500 }, key: null, cost: 0.5 })
  addEvent(st, 'opencode', { t: NOW - 2 * H, date: '2026-12-05', model: 'kimi-k3', tokens: { input: 2000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 100 }, key: null, cost: 0.4, via: true })
  st.recent = [[Math.floor((NOW - H) / 60_000), 0.5, 1500]]
  st.seen = [111, 491_000, 222, 491_001]
  st.seenEpochs = { claude: 1 }
  st.opencodeMessages = {}
  for (let i = 0; i < 10; i++) {
    st.opencodeMessages[`msg-${i}`] = { date: '2026-12-05', model: 'kimi-k3', tokens: { input: 1000 + i, cacheRead: 10, cacheWrite5m: 0, cacheWrite1h: 0, output: 120 }, cost: 0.4, via: true, updated: 1000 + i, finished: true }
  }
  st.opencodeRemainder = { '2026-12-05': { 'kimi-k3': { input: 1000, cacheRead: 500, cacheWrite5m: 0, cacheWrite1h: 0, output: 120, n: 1, c: 0.6 } } }
  st.opencodeSeedCursors = { 'some-db': 12_345 }
  st.opencodeDebitedIds = ['msg-0']
  st.files = { [pathKey('/some/session.jsonl')]: { k: 'claude', o: 999, present: true } }
  st.scannedAt = NOW
  return st
}

test('a pack truncated inside opencodeMessages salvages the complete days, seen and entries before the cut', () => {
  const st = salvageFixture()
  assert.deepEqual(unpackState(packState(st)), st, 'the untruncated round trip is unchanged')
  const packed = packState(st).join('')
  // Cut inside the msg-6 entry (about 60% through the field): msg-6 and every later entry are past the cut.
  const at = packed.indexOf('"msg-6"')
  assert.ok(at > 0)
  const salvaged = unpackState([packed.slice(0, at + 12)])
  assert.ok(salvaged)
  assert.equal(salvaged!.v, 1)
  assert.deepEqual(salvaged!.days, st.days, 'complete days survive')
  assert.deepEqual(salvaged!.seen, st.seen, 'complete seen survives')
  assert.deepEqual(salvaged!.recent, st.recent)
  assert.deepEqual(salvaged!.limits, st.limits)
  const kept: Record<string, unknown> = {}
  for (let i = 0; i < 6; i++) kept[`msg-${i}`] = st.opencodeMessages![`msg-${i}`]
  assert.deepEqual(salvaged!.opencodeMessages, kept, 'exactly the entries completed before the cut survive')
  assert.equal(salvaged!.opencodeRemainder, undefined, 'a field past the cut is absent, as in a pre-retention state')
  assert.equal(salvaged!.opencodeSeedCursors, undefined)
  assert.equal(salvaged!.opencodeDebitedIds, undefined)
  assert.deepEqual(salvaged!.files, {}, 'files rebuild by rescan from an empty map')
  assert.equal(agentView(salvaged!, 'claude', NOW).all.cost, agentView(st, 'claude', NOW).all.cost, 'salvaged claude totals match the original days')
  assert.equal(agentView(salvaged!, 'claude', NOW).all.cost > 0, true)
  assert.equal(agentView(salvaged!, 'opencode', NOW).all.cost, 0.4, 'salvaged opencode totals match the original days')
  assert.equal(agentView(salvaged!, 'opencode', NOW).all.tokens, agentView(st, 'opencode', NOW).all.tokens)
})

test('a pack truncated inside a string in a message entry drops that entry and keeps the complete prefix', () => {
  const st = salvageFixture()
  const packed = packState(st).join('')
  const entry = packed.indexOf('"msg-3"')
  const modelAt = packed.indexOf('"kimi-k3"', entry)
  assert.ok(entry > 0 && modelAt > entry)
  const salvaged = unpackState([packed.slice(0, modelAt + 3)])
  assert.ok(salvaged)
  assert.deepEqual(Object.keys(salvaged!.opencodeMessages ?? {}), ['msg-0', 'msg-1', 'msg-2'], 'the cut entry and later entries are gone')
  assert.deepEqual(salvaged!.days, st.days)
})

test('salvage keeps entries whose strings carry escapes, and drops the entry the cut lands in', () => {
  const st = salvageFixture()
  const tricky = 'msg-"quo\\ted'
  st.opencodeMessages = {
    [tricky]: { date: '2026-12-05', model: 'kimi-"k3\\x', tokens: { input: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 2 }, cost: 0.1, via: false },
    second: { date: '2026-12-05', model: 'kimi-k3', tokens: { input: 3, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 4 }, cost: 0.2, via: false },
  }
  const packed = packState(st).join('')
  const at = packed.indexOf('"second"')
  assert.ok(at > 0)
  const salvaged = unpackState([packed.slice(0, at + 15)])
  assert.ok(salvaged)
  assert.deepEqual(salvaged!.opencodeMessages, { [tricky]: st.opencodeMessages[tricky] })
})

test('a pack truncated inside days salvages nothing, and a salvaged non-1 version stays null', () => {
  const st = salvageFixture()
  const packed = packState(st).join('')
  const daysAt = packed.indexOf('"days":')
  assert.ok(daysAt > 0)
  assert.equal(unpackState([packed.slice(0, daysAt + 30)]), null, 'incomplete days are not a state worth keeping')
  const wrongVersion = packed.replace('"v":1', '"v":2')
  const at = wrongVersion.indexOf('"msg-6"')
  assert.ok(at > 0)
  assert.equal(unpackState([wrongVersion.slice(0, at + 12)]), null, 'a salvaged version other than 1 is rejected')
})

test('file keys differ for different paths and stay short', () => {
  assert.notEqual(pathKey('/a/b/1.jsonl'), pathKey('/a/b/2.jsonl'))
  assert.equal(pathKey('/a/b/1.jsonl'), pathKey('/a/b/1.jsonl'))
  assert.ok(pathKey('/Users/someone/.claude/projects/p/abc.jsonl').length <= 16)
})

const piLine = (id = 'm1') => ({
  type: 'message', id, timestamp: '2026-12-05T08:00:00Z',
  message: { role: 'assistant', model: 'gpt-5.6-terra', provider: 'openrouter', usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } } },
})

test('Pi and OMP read the same transcript format but are separate harnesses, each counted in full', () => {
  const piEvent = parsePi(piLine(), 'pi'), ompEvent = parsePi(piLine(), 'omp')
  assert.equal(piEvent?.cost, 0.25)
  // The same message id in each harness is not the same message: neither hides the other.
  assert.notEqual(piEvent?.key, ompEvent?.key)
  assert.equal(ompEvent?.key, parsePi(piLine())?.key, "OMP's key is unchanged from before Pi existed")
  const st = emptyState()
  addEvent(st, 'pi', piEvent!)
  addEvent(st, 'omp', ompEvent!)
  const pi = agentView(st, 'pi', NOW), omp = agentView(st, 'omp', NOW)
  assert.equal(pi.name, 'Pi')
  assert.equal(pi.today.cost, 0.25)
  assert.equal(pi.today.via, 0.25)
  assert.equal(omp.today.cost, 0.25)
  assert.equal(pi.all.cost, omp.all.cost)
})

test('Pi reasoning is already inside output, so it is not counted twice', () => {
  // The shape of the real Pi transcripts: totalTokens leaves reasoning out because output already has it.
  const e = parsePi({
    type: 'message', id: 'm1', timestamp: '2026-12-05T08:00:00Z',
    message: { role: 'assistant', model: 'gpt-5.6-terra', provider: 'openai', usage: { input: 1000, output: 100, cacheRead: 200, cacheWrite: 0, reasoning: 40, totalTokens: 1300, cost: { total: 0.25 } } },
  }, 'pi')
  assert.equal(e?.tokens.output, 100)
  assert.equal(sumTokens(e!.tokens), 1300)
})

test('a state saved before Pi existed gains an empty Pi map and keeps what it had', () => {
  const st = emptyState()
  addEvent(st, 'omp', { t: NOW - H, date: '2026-12-05', model: 'gpt-5.6-terra', tokens: { input: 10, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }, key: null, cost: 0.4, via: false })
  // What an older version persisted: every day map but Pi's, and no dedup generations.
  delete (st.days as unknown as Record<string, unknown>).pi
  delete (st as unknown as Record<string, unknown>).seenEpochs
  const back = unpackState(packState(st))
  assert.deepEqual(back?.days.pi, {})
  assert.equal(seenEpoch(back!, 'pi'), 0)
  assert.equal(agentView(back!, 'omp', NOW).today.cost, 0.4)
  assert.equal(agentView(back!, 'pi', NOW).hasData, false)
  assert.equal(forgetAgent(back!, 'pi'), false)
})

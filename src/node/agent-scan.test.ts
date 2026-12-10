import { assert, test } from 'orca/testing'
// @ts-ignore node typings are not shipped with Orca's test kit
import { appendFileSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { join } from 'node:path'
import { agentRoots, presentKinds, scanAgents } from './agent-scan'
import { agentView, emptyState, forgetAgent } from '../core/agents'
import { pbEncode } from '../core/antigravity-test-helpers'
import { DAY, NOW, antigravityMetadata, claudeLine, codexCount, makeAntigravityDb, makeOpenCodeDb, openSqlite, piLine, withHome } from '../../tests/helpers'

const assistant = (id: string, iso: string, input: number, output: number): string => JSON.stringify(claudeLine({ id, at: iso, input, output })) + '\n'

test('the default folders, and the ones environment variables add', () => {
  const r = agentRoots({ CLAUDE_CONFIG_DIR: '/x/a, /x/b', CODEX_HOME: '/y' }, '/h')
  assert.deepEqual(r.claude, ['/h/.claude/projects', '/h/.config/claude/projects', '/x/a/projects', '/x/b/projects'])
  assert.deepEqual(r.codex, ['/h/.codex/sessions', '/y/sessions'])
  assert.deepEqual(r.omp, ['/h/.omp/agent/sessions'])
  assert.deepEqual(r.pi, ['/h/.pi/agent/sessions'])
  assert.deepEqual(agentRoots({ PI_CODING_AGENT_DIR: '/p/agent' }, '/h').pi, ['/p/agent/sessions'])
  assert.deepEqual(agentRoots({ PI_CODING_AGENT_DIR: '/p/agent', PI_CODING_AGENT_SESSION_DIR: '/p/sessions' }, '/h').pi, ['/p/sessions'])
  assert.deepEqual(agentRoots({ PI_CODING_AGENT_SESSION_DIR: '/p/sessions' }, '/h').pi, ['/p/sessions'])
  assert.deepEqual(r.opencode, ['/h/.local/share/opencode'])
  assert.deepEqual(agentRoots({ XDG_DATA_HOME: '/d' }, '/h').opencode, ['/d/opencode'])
})

test('Claude files are read once, repeated lines count once, and only new lines are read the next time', async () => {
  await withHome(async (f) => {
    const file = join(f.paths.claude, 's1.jsonl')
    // msg-1 is written three times (one line per content block); a user line carries no usage.
    writeFileSync(file, assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 100_000) + assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 100_000) + '{"type":"user","message":{"content":"hi"}}\n' + assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 100_000) + assistant('msg-2', '2026-12-05T09:00:00Z', 1_000_000, 0))
    const st = emptyState()
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots }), 1)
    let v = agentView(st, 'claude', NOW)
    assert.equal(v.today.cost, 2 + 1 + 2) // msg-1: 1M in (2) + 0.1M out (1); msg-2: 1M in (2)
    // Nothing changed: nothing read.
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots }), 0)
    appendFileSync(file, assistant('msg-3', '2026-12-05T10:00:00Z', 1_000_000, 0))
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots }), 1)
    v = agentView(st, 'claude', NOW)
    assert.equal(v.today.cost, 7)
    // Message text is never kept.
    assert.ok(!JSON.stringify(st).includes('SECRET TEXT'))
  })
})

test('a line that was only half written is read once it is finished', async () => {
  await withHome(async (f) => {
    const file = join(f.paths.claude, 's1.jsonl')
    const whole = assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 0)
    writeFileSync(file, whole.slice(0, 80))
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots })
    assert.equal(agentView(st, 'claude', NOW).today.cost, 0)
    appendFileSync(file, whole.slice(80))
    await scanAgents(st, { now: NOW, roots: f.roots })
    assert.equal(agentView(st, 'claude', NOW).today.cost, 2)
  })
})

test('a transcript copied into a second file counts once', async () => {
  await withHome(async (f) => {
    const body = assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 0)
    writeFileSync(join(f.paths.claude, 'a.jsonl'), body)
    writeFileSync(join(f.paths.claude, 'b.jsonl'), body)
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots })
    assert.equal(agentView(st, 'claude', NOW).today.cost, 2)
  })
})

test('Codex files give tokens by model and the latest limits', async () => {
  await withHome(async (f) => {
    const file = join(f.paths.codex, 'rollout-1.jsonl')
    writeFileSync(file, JSON.stringify({ type: 'turn_context', timestamp: '2026-12-05T08:00:00Z', payload: { model: 'gpt-6.1-terra' } }) + '\n' + codexCount({ at: '2026-12-05T08:01:00Z', input: 1_000_000, cached: 0, output: 0 }) + codexCount({ at: '2026-12-05T08:02:00Z', input: 2_000_000, cached: 1_000_000, output: 100_000, limits: true }))
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots })
    const v = agentView(st, 'codex', NOW)
    // 1M uncached input (1.00), then 1M more of which all cached (0.05) plus 0.1M output (0.50).
    assert.equal(v.today.cost, 1 + 0.05 + 0.5)
    assert.equal(v.models[0].model, 'gpt-6.1-terra')
    assert.equal(v.windows[0].usedPercent, 34)
    assert.equal(v.windows[1].label, 'Weekly')
    assert.equal(v.plan, 'Plus')
    appendFileSync(file, codexCount({ at: '2026-12-05T08:03:00Z', input: 2_500_000, cached: 1_000_000, output: 100_000 }))
    await scanAgents(st, { now: NOW, roots: f.roots })
    // The update adds 0.5M uncached input and nothing else: 0.50 more.
    assert.equal(agentView(st, 'codex', NOW).today.cost, 1 + 0.05 + 0.5 + 0.5)
  })
})

test('a missing folder is fine, and old files that were never read are left alone', async () => {
  await withHome(async (f) => {
    const st = emptyState()
    assert.equal(await scanAgents(st, { now: NOW, roots: { claude: [join(f.home, 'nope')], codex: [], omp: [], pi: [], opencode: [], antigravity: [] } }), 0)
    // The very first scan skips files untouched for longer than the window; here every file is new, so the limit applies.
    const old = join(f.paths.claude, 'old.jsonl')
    writeFileSync(old, assistant('msg-old', '2026-10-01T08:00:00Z', 1_000_000, 0))
    assert.equal(await scanAgents(st, { now: NOW + 90 * 86_400_000, roots: f.roots, maxAgeDays: 35 }), 0)
  })
})

test('the first scan reaches back all 120 retained days, and no further', async () => {
  await withHome(async (f) => {
    // Last touched just inside the retained window: an old file, but one with history worth keeping.
    const keep = join(f.paths.claude, 'keep.jsonl')
    const keepAt = NOW - 120 * DAY + 1000
    writeFileSync(keep, assistant('msg-keep', new Date(keepAt).toISOString(), 1_000_000, 0))
    utimesSync(keep, new Date(keepAt), new Date(keepAt))
    const st = emptyState()
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots }), 1)
    assert.equal(Object.keys(st.files).length, 1)
    assert.equal(agentView(st, 'claude', NOW).hasData, true)
    // Just outside it: nothing from it would survive pruning, so it is not read at all.
    rmSync(keep)
    const gone = join(f.paths.claude, 'gone.jsonl')
    const goneAt = NOW - 120 * DAY - 1000
    writeFileSync(gone, assistant('msg-gone', new Date(goneAt).toISOString(), 1_000_000, 0))
    utimesSync(gone, new Date(goneAt), new Date(goneAt))
    const st2 = emptyState()
    assert.equal(await scanAgents(st2, { now: NOW, roots: f.roots }), 0)
    assert.equal(Object.keys(st2.files).length, 0)
  })
})

test('only the agents asked for are read', async () => {
  await withHome(async (f) => {
    writeFileSync(join(f.paths.claude, 's1.jsonl'), assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 0))
    writeFileSync(join(f.paths.codex, 'r.jsonl'), codexCount({ at: '2026-12-05T08:01:00Z', input: 1_000_000, cached: 0, output: 0 }))
    const st = emptyState()
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['codex'] }), 1)
    assert.equal(agentView(st, 'claude', NOW).hasData, false)
    assert.equal(agentView(st, 'codex', NOW).hasData, true)
  })
})

test('the bookmark of a file that is gone is dropped, and the others are kept', async () => {
  await withHome(async (f) => {
    const a = join(f.paths.claude, 'a.jsonl'), b = join(f.paths.claude, 'b.jsonl')
    writeFileSync(a, assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 0))
    writeFileSync(b, assistant('msg-2', '2026-12-05T09:00:00Z', 1_000_000, 0))
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots })
    assert.equal(Object.keys(st.files).length, 2)
    rmSync(a)
    await scanAgents(st, { now: NOW, roots: f.roots })
    assert.equal(Object.keys(st.files).length, 1)
    // The money already counted stays.
    assert.equal(agentView(st, 'claude', NOW).today.cost, 4)
  })
})

test('progress counts bytes, reaches the total, and the work is read in small pieces', async () => {
  await withHome(async (f) => {
    // About 3 MB of one session: more than one read piece.
    let body = ''
    for (let i = 0; i < 6000; i++) body += assistant(`msg-${i}`, '2026-12-05T08:00:00Z', 1000, 10)
    writeFileSync(join(f.paths.claude, 'big.jsonl'), body)
    const seen: [number, number][] = []
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots, onProgress: (done, total) => { seen.push([done, total]) } })
    assert.ok(seen.length >= 1)
    assert.ok(seen.every(([d, t]) => d <= t && t === body.length), 'never more than the total, which is the bytes to read')
    assert.deepEqual(seen.at(-1), [body.length, body.length])
    assert.equal(agentView(st, 'claude', NOW).today.cost, 6000 * (1000 * 2 + 10 * 10) / 1e6)
  })
})

test('OMP sessions give the cost OMP wrote down, split by whether it went through an OpenRouter or DeepSeek key', async () => {
  await withHome(async (f) => {
    const dir = join(f.home, '.omp', 'agent', 'sessions', '--proj--')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, '2026-12-05T08-00-00-000Z_abc.jsonl')
    writeFileSync(file, JSON.stringify({ type: 'session', id: 's', timestamp: '2026-12-05T07:59:00Z' }) + '\n' + piLine({ id: 'm1', at: '2026-12-05T08:00:00Z', provider: 'openai', model: 'gpt-5.6-terra', input: 1000, output: 100, cost: 0.25 }) + piLine({ id: 'm2', at: '2026-12-05T08:05:00Z', provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash', input: 2000, output: 200, cost: 0.05 }) + piLine({ id: 'm1', at: '2026-12-05T08:00:00Z', provider: 'openai', model: 'gpt-5.6-terra', input: 1000, output: 100, cost: 0.25 }) + '{"type":"message","message":{"role":"user"}}\n')
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: { ...f.roots, omp: [join(f.home, '.omp', 'agent', 'sessions')] }, kinds: ['omp'] })
    const v = agentView(st, 'omp', NOW)
    assert.equal(v.hasData, true)
    // m1 counts once even though its line is repeated; the two costs add up, and the second went through OpenRouter.
    assert.equal(v.today.cost, 0.3)
    assert.equal(v.today.via, 0.05)
    assert.equal(v.today.tokens, 1100 + 2200)
    assert.deepEqual(v.models.map((m) => m.model), ['gpt-5.6-terra', 'deepseek/deepseek-v4.1-flash'])
    assert.equal(v.unpricedModels.length, 0)
    assert.ok(!JSON.stringify(st).includes('SECRET TEXT'))
  })
})

test('Pi sessions are read from its own folder, apart from OMP even when message ids match', async () => {
  await withHome(async (f) => {
    const piDir = join(f.home, '.pi', 'agent', 'sessions', '--proj--')
    const ompDir = join(f.home, '.omp', 'agent', 'sessions', '--proj--')
    mkdirSync(piDir, { recursive: true })
    mkdirSync(ompDir, { recursive: true })
    const at = '2026-12-05T08:00:00Z'
    writeFileSync(join(piDir, 's.jsonl'), piLine({ id: 'm1', at, provider: 'openai', model: 'gpt-5.6-terra', input: 1000, output: 100, cost: 0.25 }) + piLine({ id: 'm2', at, provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash', input: 2000, output: 200, cost: 0.05 }) + piLine({ id: 'm1', at, provider: 'openai', model: 'gpt-5.6-terra', input: 1000, output: 100, cost: 0.25 }))
    writeFileSync(join(ompDir, 's.jsonl'), piLine({ id: 'm1', at, provider: 'openai', model: 'gpt-5.6-terra', input: 1000, output: 100, cost: 0.5 }))
    const st = emptyState()
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['pi', 'omp'] }), 2)
    const pv = agentView(st, 'pi', NOW), ov = agentView(st, 'omp', NOW)
    assert.equal(pv.hasData, true)
    assert.equal(pv.today.cost, 0.3)
    assert.equal(pv.today.via, 0.05)
    assert.equal(pv.today.tokens, 1100 + 2200)
    // The same id in OMP belongs to OMP: Pi's copy did not hide it, nor OMP's hide Pi's.
    assert.equal(ov.today.cost, 0.5)
    const present = await presentKinds(f.roots)
    assert.equal(present.pi, true)
    assert.equal(present.omp, true)
    assert.ok(!JSON.stringify(st).includes('SECRET TEXT'))
  })
})

test('turning Pi off forgets its bookmarks and dedup, so turning it on again counts recent history', async () => {
  await withHome(async (f) => {
    const dir = join(f.home, '.pi', 'agent', 'sessions', '--proj--')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 's.jsonl'), piLine({ id: 'm1', at: '2026-12-05T08:00:00Z', provider: 'openai', model: 'gpt-5.6-terra', input: 1000, output: 100, cost: 0.25 }))
    const st = emptyState()
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['pi'] }), 1)
    assert.equal(agentView(st, 'pi', NOW).today.cost, 0.25)
    // What the worker persists when Pi is switched off: its days and file bookmarks go.
    assert.equal(forgetAgent(st, 'pi'), true)
    // Switching it back on must count the same recent file again, not hide it behind the shared seen hashes.
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['pi'] }), 1)
    assert.equal(agentView(st, 'pi', NOW).today.cost, 0.25)
  })
})

test('OpenCode: finished messages are read from its database once, with the cost it wrote down', async () => {
  await withHome(async (f) => {
    const db = await makeOpenCodeDb(f.paths.opencode, [
      { id: 'a', at: '2026-12-05T08:00:00Z', provider: 'opencode-go', cost: 0.4 },
      { id: 'b', at: '2026-12-05T09:00:00Z', provider: 'openrouter', cost: 0.1 },
      { id: 'c', at: '2026-12-05T10:00:00Z', provider: 'opencode-go', cost: 9, done: false },
    ])
    if (!db) return
    const roots = { ...f.roots, opencode: [f.paths.opencode] }
    assert.equal((await presentKinds(roots)).opencode, true)
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots, kinds: ['opencode'] })
    let v = agentView(st, 'opencode', NOW)
    // The unfinished message is left until it finishes.
    assert.equal(v.today.cost, 0.5)
    assert.equal(v.today.via, 0.1)
    assert.equal(v.today.tokens, 2 * (1000 + 100 + 20 + 500))
    assert.ok(!JSON.stringify(st).includes('SECRET TEXT'))
    // A second read finds nothing new; the finished message then counts, once.
    await scanAgents(st, { now: NOW, roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).today.cost, 0.5)
    const db2 = await openSqlite(join(f.paths.opencode, 'opencode.db'))
    if (!db2) return
    db2.prepare("UPDATE session_message SET data = json_set(data, '$.time.completed', ?), time_updated = ? WHERE id = 'c'").run(Date.parse('2026-12-05T10:00:01Z'), Date.parse('2026-12-05T10:00:02Z'))
    db2.close()
    await scanAgents(st, { now: NOW, roots, kinds: ['opencode'] })
    await scanAgents(st, { now: NOW, roots, kinds: ['opencode'] })
    v = agentView(st, 'opencode', NOW)
    assert.equal(v.today.cost, 9.5)
  })
})

test('which agents are on this machine is told from their folders', async () => {
  await withHome(async (f) => {
    const p = await presentKinds({ ...f.roots, omp: [join(f.home, 'no')], pi: [join(f.home, 'no')], opencode: [join(f.home, 'no')] })
    assert.deepEqual(p, { claude: true, codex: true, omp: false, pi: false, opencode: false, antigravity: false })
  })
})

test("Antigravity: responses are read from each conversation's database once, with no message text, and a response still being written counts when it finishes", async () => {
  await withHome(async (f) => {
    const at = '2026-12-05T08:00:00Z'
    const secs = Date.parse(at) / 1000
    const secret = new TextEncoder().encode('SECRET TEXT')
    const db = await makeAntigravityDb(f.paths.antigravity, [
      { at, type: 14, metadata: pbEncode([[1, [[1, secs]]]]), payload: secret }, // the user's message
      { at, response: 'r1', input: 1000, output: 100, payload: secret },
      { at, response: 'r2', usage: false, status: 1, payload: secret }, // still being written
    ])
    if (!db) return
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['antigravity'] })
    let v = agentView(st, 'antigravity', NOW)
    assert.equal(v.name, 'Antigravity')
    assert.equal(v.today.tokens, 1100)
    // No public price: the tokens are counted and kept out of the cost, which stays at zero.
    assert.equal(v.today.cost, 0)
    assert.equal(v.today.unpriced, 1100)
    assert.deepEqual(v.unpricedModels, ['gemini-4-hydrogen-low'])
    // The response that was still being written gets its counts, and is read on the next scan.
    const db2 = await openSqlite(join(f.paths.antigravity, 'conv-a.db'))
    if (!db2) return
    db2.prepare('UPDATE steps SET metadata = ?, status = 3 WHERE idx = 2').run(antigravityMetadata({ at, response: 'r2', input: 2000, output: 200 }))
    db2.close()
    utimesSync(join(f.paths.antigravity, 'conv-a.db'), new Date(NOW), new Date(NOW + 5000))
    await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['antigravity'] })
    v = agentView(st, 'antigravity', NOW)
    assert.equal(v.today.tokens, 1100 + 2200)
    // Nothing new: nothing counts twice.
    await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['antigravity'] })
    assert.equal(agentView(st, 'antigravity', NOW).today.tokens, 3300)
    // A copied conversation has the same response ids, so it adds nothing.
    const copy = await makeAntigravityDb(f.paths.antigravity, [{ at, response: 'r1', input: 1000, output: 100 }], { name: 'conv-copy.db' })
    if (!copy) return
    copy.close()
    await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['antigravity'] })
    assert.equal(agentView(st, 'antigravity', NOW).today.tokens, 3300)
    assert.ok(!JSON.stringify(st).includes('SECRET TEXT'))
    assert.equal((await presentKinds(f.roots)).antigravity, true)
    // Turned off, what was read is forgotten.
    forgetAgent(st, 'antigravity')
    assert.equal(agentView(st, 'antigravity', NOW).hasData, false)
  })
})

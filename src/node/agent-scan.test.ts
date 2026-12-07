import { assert, test } from 'orca/testing'
// @ts-ignore node typings are not shipped with Orca's test kit
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { tmpdir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's test kit
import { join } from 'node:path'
import { agentRoots, presentKinds, scanAgents } from './agent-scan'
import { agentView, emptyState } from '../core/agents'

const NOW = Date.parse('2026-12-05T12:00:00Z')

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'fishbone-agents-'))
  const claude = join(home, '.claude', 'projects', 'proj-a')
  const codex = join(home, '.codex', 'sessions', '2026', '12', '05')
  mkdirSync(claude, { recursive: true })
  mkdirSync(codex, { recursive: true })
  return { home, claude, codex, roots: agentRoots({}, home), done: () => rmSync(home, { recursive: true, force: true }) }
}

const assistant = (id: string, iso: string, input: number, output: number) =>
  JSON.stringify({ type: 'assistant', timestamp: iso, requestId: `r-${id}`, message: { id, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'SECRET TEXT' }], usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + '\n'

test('the default folders, and the ones environment variables add', () => {
  const r = agentRoots({ CLAUDE_CONFIG_DIR: '/x/a, /x/b', CODEX_HOME: '/y' }, '/h')
  assert.deepEqual(r.claude, ['/h/.claude/projects', '/h/.config/claude/projects', '/x/a/projects', '/x/b/projects'])
  assert.deepEqual(r.codex, ['/h/.codex/sessions', '/y/sessions'])
  assert.deepEqual(r.omp, ['/h/.omp/agent/sessions'])
  assert.deepEqual(r.opencode, ['/h/.local/share/opencode'])
  assert.deepEqual(agentRoots({ XDG_DATA_HOME: '/d' }, '/h').opencode, ['/d/opencode'])
})

test('Claude files are read once, repeated lines count once, and only new lines are read the next time', async () => {
  const f = fixture()
  try {
    const file = join(f.claude, 's1.jsonl')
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
  } finally {
    f.done()
  }
})

test('a line that was only half written is read once it is finished', async () => {
  const f = fixture()
  try {
    const file = join(f.claude, 's1.jsonl')
    const whole = assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 0)
    writeFileSync(file, whole.slice(0, 80))
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots })
    assert.equal(agentView(st, 'claude', NOW).today.cost, 0)
    appendFileSync(file, whole.slice(80))
    await scanAgents(st, { now: NOW, roots: f.roots })
    assert.equal(agentView(st, 'claude', NOW).today.cost, 2)
  } finally {
    f.done()
  }
})

test('a transcript copied into a second file counts once', async () => {
  const f = fixture()
  try {
    const body = assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 0)
    writeFileSync(join(f.claude, 'a.jsonl'), body)
    writeFileSync(join(f.claude, 'b.jsonl'), body)
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots })
    assert.equal(agentView(st, 'claude', NOW).today.cost, 2)
  } finally {
    f.done()
  }
})

const tc = (iso: string, input: number, cached: number, output: number, limits = false) =>
  JSON.stringify({ type: 'event_msg', timestamp: iso, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } }, ...(limits ? { rate_limits: { plan_type: 'plus', primary: { used_percent: 34, window_minutes: 300, resets_at: Math.floor(NOW / 1000) + 7200 }, secondary: { used_percent: 18, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 86400 } } } : {}) } }) + '\n'

test('Codex files give tokens by model and the latest limits', async () => {
  const f = fixture()
  try {
    const file = join(f.codex, 'rollout-1.jsonl')
    writeFileSync(file, JSON.stringify({ type: 'turn_context', timestamp: '2026-12-05T08:00:00Z', payload: { model: 'gpt-6.1-terra' } }) + '\n' + tc('2026-12-05T08:01:00Z', 1_000_000, 0, 0) + tc('2026-12-05T08:02:00Z', 2_000_000, 1_000_000, 100_000, true))
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots })
    const v = agentView(st, 'codex', NOW)
    // 1M uncached input (1.00), then 1M more of which all cached (0.05) plus 0.1M output (0.50).
    assert.equal(v.today.cost, 1 + 0.05 + 0.5)
    assert.equal(v.models[0].model, 'gpt-6.1-terra')
    assert.equal(v.windows[0].usedPercent, 34)
    assert.equal(v.windows[1].label, 'Weekly')
    assert.equal(v.plan, 'Plus')
    appendFileSync(file, tc('2026-12-05T08:03:00Z', 2_500_000, 1_000_000, 100_000))
    await scanAgents(st, { now: NOW, roots: f.roots })
    // The update adds 0.5M uncached input and nothing else: 0.50 more.
    assert.equal(agentView(st, 'codex', NOW).today.cost, 1 + 0.05 + 0.5 + 0.5)
  } finally {
    f.done()
  }
})

test('a missing folder is fine, and old files that were never read are left alone', async () => {
  const f = fixture()
  try {
    const st = emptyState()
    assert.equal(await scanAgents(st, { now: NOW, roots: { claude: [join(f.home, 'nope')], codex: [], omp: [], opencode: [] } }), 0)
    // The very first scan skips files untouched for longer than the window; here every file is new, so the limit applies.
    const old = join(f.claude, 'old.jsonl')
    writeFileSync(old, assistant('msg-old', '2026-10-01T08:00:00Z', 1_000_000, 0))
    assert.equal(await scanAgents(st, { now: NOW + 90 * 86_400_000, roots: f.roots, maxAgeDays: 35 }), 0)
  } finally {
    f.done()
  }
})

test('only the agents asked for are read', async () => {
  const f = fixture()
  try {
    writeFileSync(join(f.claude, 's1.jsonl'), assistant('msg-1', '2026-12-05T08:00:00Z', 1_000_000, 0))
    writeFileSync(join(f.codex, 'r.jsonl'), tc('2026-12-05T08:01:00Z', 1_000_000, 0, 0))
    const st = emptyState()
    assert.equal(await scanAgents(st, { now: NOW, roots: f.roots, kinds: ['codex'] }), 1)
    assert.equal(agentView(st, 'claude', NOW).hasData, false)
    assert.equal(agentView(st, 'codex', NOW).hasData, true)
  } finally {
    f.done()
  }
})

test('the bookmark of a file that is gone is dropped, and the others are kept', async () => {
  const f = fixture()
  try {
    const a = join(f.claude, 'a.jsonl'), b = join(f.claude, 'b.jsonl')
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
  } finally {
    f.done()
  }
})

test('progress counts bytes, reaches the total, and the work is read in small pieces', async () => {
  const f = fixture()
  try {
    // About 3 MB of one session: more than one read piece.
    let body = ''
    for (let i = 0; i < 6000; i++) body += assistant(`msg-${i}`, '2026-12-05T08:00:00Z', 1000, 10)
    writeFileSync(join(f.claude, 'big.jsonl'), body)
    const seen: [number, number][] = []
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: f.roots, onProgress: (done, total) => { seen.push([done, total]) } })
    assert.ok(seen.length >= 1)
    assert.ok(seen.every(([d, t]) => d <= t && t === body.length), 'never more than the total, which is the bytes to read')
    assert.deepEqual(seen.at(-1), [body.length, body.length])
    assert.equal(agentView(st, 'claude', NOW).today.cost, 6000 * (1000 * 2 + 10 * 10) / 1e6)
  } finally {
    f.done()
  }
})

const pi = (id: string, iso: string, provider: string, model: string, input: number, output: number, cost: number) =>
  JSON.stringify({ type: 'message', id, parentId: null, timestamp: iso, message: { role: 'assistant', model, provider, content: [{ type: 'text', text: 'SECRET TEXT' }], usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: cost } } } }) + '\n'

test('OMP sessions give the cost OMP wrote down, split by whether it went through an OpenRouter or DeepSeek key', async () => {
  const f = fixture()
  try {
    const dir = join(f.home, '.omp', 'agent', 'sessions', '--proj--')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, '2026-12-05T08-00-00-000Z_abc.jsonl')
    writeFileSync(file, JSON.stringify({ type: 'session', id: 's', timestamp: '2026-12-05T07:59:00Z' }) + '\n' + pi('m1', '2026-12-05T08:00:00Z', 'openai', 'gpt-5.6-terra', 1000, 100, 0.25) + pi('m2', '2026-12-05T08:05:00Z', 'openrouter', 'deepseek/deepseek-v4.1-flash', 2000, 200, 0.05) + pi('m1', '2026-12-05T08:00:00Z', 'openai', 'gpt-5.6-terra', 1000, 100, 0.25) + '{"type":"message","message":{"role":"user"}}\n')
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
  } finally {
    f.done()
  }
})

test('OpenCode: finished messages are read from its database once, with the cost it wrote down', async () => {
  const f = fixture()
  try {
    // @ts-ignore node:sqlite has no typings here
    const sqlite: any = await import('node:sqlite').catch(() => null)
    if (!sqlite) return
    const dir = join(f.home, '.local', 'share', 'opencode')
    mkdirSync(dir, { recursive: true })
    const dbPath = join(dir, 'opencode.db')
    const db = new sqlite.DatabaseSync(dbPath)
    db.exec('CREATE TABLE session_v2 (id text primary key, fork_session_id text, time_created integer, directory text)')
    db.exec('CREATE TABLE session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)')
    db.prepare('INSERT INTO session_v2 VALUES (?, NULL, ?, ?)').run('s1', Date.parse('2026-12-05T07:00:00Z'), '/work')
    const msg = (id: string, at: string, provider: string, cost: number, done: boolean, secret = 'SECRET TEXT') => db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, 's1', 'assistant', 1, Date.parse(at), Date.parse(at) + 1000, JSON.stringify({ model: { id: 'kimi-k3', providerID: provider }, tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } }, cost, time: done ? { completed: Date.parse(at) + 900 } : {}, content: secret }))
    msg('a', '2026-12-05T08:00:00Z', 'opencode-go', 0.4, true)
    msg('b', '2026-12-05T09:00:00Z', 'openrouter', 0.1, true)
    msg('c', '2026-12-05T10:00:00Z', 'opencode-go', 9, false)
    db.close()
    const roots = { ...f.roots, opencode: [dir] }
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
    const db2 = new sqlite.DatabaseSync(join(dir, 'opencode.db'))
    db2.prepare("UPDATE session_message SET data = json_set(data, '$.time.completed', ?), time_updated = ? WHERE id = 'c'").run(Date.parse('2026-12-05T10:00:01Z'), Date.parse('2026-12-05T10:00:02Z'))
    db2.close()
    await scanAgents(st, { now: NOW, roots, kinds: ['opencode'] })
    await scanAgents(st, { now: NOW, roots, kinds: ['opencode'] })
    v = agentView(st, 'opencode', NOW)
    assert.equal(v.today.cost, 9.5)
  } finally {
    f.done()
  }
})

test('which agents are on this machine is told from their folders', async () => {
  const f = fixture()
  try {
    const p = await presentKinds({ ...f.roots, omp: [join(f.home, 'no')], opencode: [join(f.home, 'no')] })
    assert.deepEqual(p, { claude: true, codex: true, omp: false, opencode: false })
  } finally {
    f.done()
  }
})

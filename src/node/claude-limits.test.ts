import { assert, test } from 'orca/testing'
import { fetchClaudeLimits } from './claude-limits'

const NOW = Date.parse('2026-12-07T12:00:00Z')
const cred = (over: Record<string, unknown> = {}) => JSON.stringify({ claudeAiOauth: { accessToken: 'SECRET-TOKEN', refreshToken: 'SECRET-REFRESH', expiresAt: NOW + 3_600_000, subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', ...over } })
const reply = (status: number, body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
const good = { five_hour: { utilization: 25, resets_at: new Date(NOW + 3_600_000).toISOString() }, seven_day: { utilization: 50, resets_at: new Date(NOW + 86_400_000).toISOString() } }
const noFile = async () => { throw new Error('ENOENT') }

test('the sign-in is read from the file Claude Code keeps, sent to Anthropic only, and the limits come back', async () => {
  let seen: { url: string; auth: string | null } | null = null
  const f = (async (url: string, init: RequestInit) => { seen = { url, auth: new Headers(init.headers).get('authorization') }; return new Response(JSON.stringify(good)) }) as unknown as typeof fetch
  const r = await fetchClaudeLimits({ now: NOW, env: {}, home: '/h', platform: 'linux', readFile: async (p) => { assert.equal(p, '/h/.claude/.credentials.json'); return cred() }, fetch: f })
  assert.equal(r.ok, true)
  assert.equal(seen!.url, 'https://api.anthropic.com/api/oauth/usage')
  assert.equal(seen!.auth, 'Bearer SECRET-TOKEN')
  if (r.ok) { assert.deepEqual(r.limits.limits.map((l) => l.label), ['5-hour', 'Weekly']); assert.equal(r.limits.plan, 'Max 20x') }
  assert.ok(!JSON.stringify(r).includes('SECRET'))
})

test('on a Mac without the file, the Keychain item is read, and a custom config folder has its own item', async () => {
  const asked: string[] = []
  const r = await fetchClaudeLimits({ now: NOW, env: { CLAUDE_CONFIG_DIR: '/x/cfg' }, home: '/h', platform: 'darwin', readFile: noFile, keychain: async (s) => { asked.push(s); return s === 'Claude Code-credentials' ? null : cred() }, fetch: reply(200, good) })
  assert.equal(r.ok, true)
  assert.equal(asked[0], 'Claude Code-credentials')
  assert.match(asked[1], /^Claude Code-credentials-[0-9a-f]{8}$/)
})

test('the Keychain is never asked for on other systems or when the file is there', async () => {
  let asked = 0
  const keychain = async () => { asked++; return cred() }
  await fetchClaudeLimits({ now: NOW, env: {}, home: '/h', platform: 'darwin', readFile: async () => cred(), keychain, fetch: reply(200, good) })
  await fetchClaudeLimits({ now: NOW, env: {}, home: '/h', platform: 'linux', readFile: noFile, keychain, fetch: reply(200, good) })
  assert.equal(asked, 0)
})

test('each way it can go wrong gives a plain sentence, and never the token', async () => {
  const base = { now: NOW, env: {}, home: '/h', platform: 'linux', readFile: async () => cred() }
  const cases: [string, Parameters<typeof fetchClaudeLimits>[0]][] = [
    ['no sign-in', { ...base, readFile: noFile }],
    ['expired', { ...base, readFile: async () => cred({ expiresAt: NOW - 1 }) }],
    ['401', { ...base, fetch: reply(401, {}) }],
    ['403', { ...base, fetch: reply(403, {}) }],
    ['429', { ...base, fetch: reply(429, {}) }],
    ['500', { ...base, fetch: reply(500, {}) }],
    ['no limits', { ...base, fetch: reply(200, { something: 1 }) }],
    ['offline', { ...base, fetch: (async () => { throw new Error('boom SECRET-TOKEN') }) as unknown as typeof fetch }],
  ]
  const seen = new Set<string>()
  for (const [name, deps] of cases) {
    const r = await fetchClaudeLimits(deps)
    assert.equal(r.ok, false, name)
    if (!r.ok) { assert.ok(r.error.length > 10, name); assert.ok(!r.error.includes('SECRET'), name); seen.add(r.error) }
  }
  assert.equal(seen.size, cases.length, 'each has its own message')
})

test('a Mac that will not give the Keychain item says what to do', async () => {
  const r = await fetchClaudeLimits({ now: NOW, env: {}, home: '/h', platform: 'darwin', readFile: noFile, keychain: async () => null })
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /Allow/)
})

import { assert, test } from 'orca/testing'
import { fetchGoUsage, goWindows, parseGoLogin, parseGoUsage } from './opencode-go'
import { reply } from '../../tests/helpers'

// A November instant: this suite's reply and resets are relative to it, so it is not the shared December NOW.
const NOW = Date.parse('2026-11-21T12:00:00Z')
const DOC = { usage: { rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' }, weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' }, monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' } } }

test("OpenCode's documented reply gives the three meters with percent and reset", () => {
  const u = parseGoUsage(DOC, NOW)
  assert.deepEqual(u?.meters.map((m) => [m.label, m.p, m.limited]), [['5-hour', 30, false], ['Weekly', 100, true], ['Monthly', 50, false]])
  assert.equal(u?.meters[0].r, Date.parse('2026-11-21T15:00:00Z'))
  assert.equal(parseGoUsage({ usage: {} }, NOW), null)
  assert.equal(parseGoUsage({ usage: { rolling: { percent: 'lots' } } }, NOW), null)
  assert.equal(parseGoUsage(null, NOW), null)
})

test('meters become windows: used percent while counting, nothing once the reset has passed', () => {
  const late = Date.parse('2026-11-23T12:00:00Z')
  const w = goWindows(parseGoUsage(DOC, NOW)!, late)
  assert.equal(w[0].active, false)
  assert.equal(w[0].usedPercent, null)
  assert.equal(w[2].usedPercent, 50)
  const now = goWindows(parseGoUsage(DOC, NOW)!, NOW)
  assert.equal(now[1].usedPercent, 100)
  assert.equal(now[0].inferred, false)
})

test('the key goes to OpenCode only as a bearer token, and every failure has its own plain sentence', async () => {
  let seen: { url: string; auth: string | null } | null = null
  const f = (async (u: string, init: RequestInit) => { seen = { url: u, auth: new Headers(init.headers).get('authorization') }; return new Response(JSON.stringify(DOC)) }) as unknown as typeof fetch
  const ok = await fetchGoUsage('SECRET-KEY', NOW, f)
  assert.equal(ok.ok, true)
  assert.equal(seen!.url, 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(seen!.auth, 'Bearer SECRET-KEY')
  const messages = new Set<string>()
  for (const [status, rejected] of [[401, true], [403, true], [429, false], [500, false]] as const) {
    const r = await fetchGoUsage('SECRET-KEY', NOW, reply(status, {}))
    assert.equal(r.ok, false)
    if (!r.ok) { assert.equal(r.rejected, rejected); assert.ok(!r.error.includes('SECRET')); messages.add(r.error) }
  }
  const down = await fetchGoUsage('SECRET-KEY', NOW, (async () => { throw new Error('boom SECRET-KEY') }) as unknown as typeof fetch)
  assert.equal(down.ok, false)
  if (!down.ok) messages.add(down.error)
  const none = await fetchGoUsage('k', NOW, reply(200, { nothing: 1 }))
  if (!none.ok) messages.add(none.error)
  assert.equal(messages.size, 6)
})

test("OpenCode's stored sign-in gives its token: an oauth access token or a pasted api key, nothing else", () => {
  assert.deepEqual(parseGoLogin(JSON.stringify({ type: 'oauth', access: ' AT ', refresh: 'RT', expires: 1_800_000_000_000 })), { token: 'AT', expiresAt: 1_800_000_000_000 })
  assert.equal(parseGoLogin({ type: 'oauth', access: 'AT', expires: 1_800_000_000 })?.expiresAt, 1_800_000_000_000) // seconds become ms
  assert.deepEqual(parseGoLogin({ type: 'api', key: 'K' }), { token: 'K', expiresAt: null })
  assert.equal(parseGoLogin({ type: 'wellknown', token: 'T' }), null)
  assert.equal(parseGoLogin({ type: 'oauth', refresh: 'RT' }), null)
  assert.equal(parseGoLogin('not json'), null)
  assert.equal(parseGoLogin(null), null)
})

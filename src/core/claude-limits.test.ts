import { assert, test } from 'orca/testing'
import { claudePlan, claudeWindows, parseCredentials, parseUsage } from './claude-limits'
import { agentView, addEvent, emptyState } from './agents'
import { NOW_LIMITS as NOW } from '../../tests/helpers'
const iso = (ms: number) => new Date(ms).toISOString()

test('the usage reply gives the 5-hour and weekly limits, and a per-model weekly one when there is one', () => {
  const l = parseUsage({ five_hour: { utilization: 34.5, resets_at: iso(NOW + 3_600_000) }, seven_day: { utilization: 61, resets_at: iso(NOW + 86_400_000) }, seven_day_sonnet: { utilization: 12, resets_at: iso(NOW + 86_400_000) }, seven_day_opus: null, extra_usage: { is_enabled: false } }, NOW)
  assert.deepEqual(l?.limits.map((x) => [x.label, x.p]), [['5-hour', 34.5], ['Weekly', 61], ['Weekly · Sonnet', 12]])
  assert.equal(l?.limits[0].r, NOW + 3_600_000)
  assert.equal(l?.at, NOW)
})

test('a percent is kept between 0 and 100, a reset can be seconds or text, and nothing usable gives null', () => {
  assert.equal(parseUsage({ five_hour: { utilization: 140, resets_at: Math.floor(NOW / 1000) } }, NOW)?.limits[0].p, 100)
  assert.equal(parseUsage({ five_hour: { utilization: 3, resets_at: Math.floor(NOW / 1000) } }, NOW)?.limits[0].r, Math.floor(NOW / 1000) * 1000)
  assert.equal(parseUsage({ five_hour: { utilization: 3, resets_at: null } }, NOW)?.limits[0].r, null)
  assert.equal(parseUsage({ five_hour: { utilization: 'lots' } }, NOW), null)
  assert.equal(parseUsage({ seven_day_opus: { utilization: 5 } }, NOW), null)
  assert.equal(parseUsage(null, NOW), null)
  assert.equal(parseUsage([], NOW), null)
})

test("only the access token and its end time are taken from Claude Code's stored sign-in", () => {
  const c = parseCredentials(JSON.stringify({ claudeAiOauth: { accessToken: 'tok-1', refreshToken: 'NEVER', expiresAt: NOW + 1000, scopes: ['user:profile'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } }))
  assert.deepEqual(c, { token: 'tok-1', expiresAt: NOW + 1000, plan: 'Max 20x' })
  assert.ok(!JSON.stringify(c).includes('NEVER'))
  assert.equal(parseCredentials('not json'), null)
  assert.equal(parseCredentials(JSON.stringify({ claudeAiOauth: {} })), null)
  assert.equal(parseCredentials(JSON.stringify({ other: 1 })), null)
})

test('a reported limit shows its percent and reset, with what was spent in the 5-hour one', () => {
  const l = parseUsage({ five_hour: { utilization: 40, resets_at: iso(NOW + 2 * 3_600_000) }, seven_day: { utilization: 70, resets_at: iso(NOW - 60_000) } }, NOW - 120_000)!
  // The window began 3 hours ago: a minute 4 hours ago is before it, a minute 1 hour ago is inside it.
  const recent: [number, number, number][] = [[Math.floor((NOW - 4 * 3_600_000) / 60_000), 9, 1], [Math.floor((NOW - 3_600_000) / 60_000), 2.5, 1]]
  const [five, week] = claudeWindows(l, recent, NOW)
  assert.equal(five.usedPercent, 40)
  assert.equal(five.inferred, false)
  assert.equal(five.cost, 2.5)
  assert.equal(five.resetsAt, NOW + 2 * 3_600_000)
  assert.equal(week.active, false)
  assert.equal(week.usedPercent, null)
})

test('the Claude view uses the reported limits when it is given them, and works the window out when not', () => {
  const st = emptyState()
  addEvent(st, 'claude', { t: NOW - 3_600_000, date: '2026-12-07', model: 'claude-sonnet-5-5', tokens: { input: 1e6, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 }, key: null })
  assert.equal(agentView(st, 'claude', NOW).windows[0].inferred, true)
  const real = parseUsage({ five_hour: { utilization: 20, resets_at: iso(NOW + 3_600_000) } }, NOW)
  const w = agentView(st, 'claude', NOW, real).windows
  assert.equal(w.length, 1)
  assert.equal(w[0].inferred, false)
  assert.equal(w[0].usedPercent, 20)
  // Codex ignores it.
  assert.equal(agentView(st, 'codex', NOW, real).windows.length, 0)
})

test('the plan is named from the sign-in: its type, and the multiplier when the tier has one', () => {
  assert.equal(claudePlan('max', 'default_claude_max_5x'), 'Max 5x')
  assert.equal(claudePlan('pro', 'default_claude_ai'), 'Pro')
  assert.equal(claudePlan('team', undefined), 'Team')
  assert.equal(claudePlan('', 'default_claude_max_20x'), null)
  assert.equal(claudePlan(undefined, undefined), null)
})

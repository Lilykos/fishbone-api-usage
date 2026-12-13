// Runs src/worker.ts over a mock host with OpenRouter faked at the fetch boundary.
import { assert, mockHost as baseMockHost, mountWorker, test as baseTest } from 'orca/testing'
// @ts-ignore node typings are not shipped with Orca's test kit
import { after } from 'node:test'
// @ts-ignore node typings are not shipped with Orca's test kit
import { AsyncLocalStorage } from 'node:async_hooks'
// @ts-ignore node typings are not shipped with Orca's test kit
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { tmpdir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's test kit
import { join } from 'node:path'

declare const process: { env: Record<string, string | undefined> }
import * as main from './worker'
import type { DeepSeekView, Report, Settings, Status } from './protocol'
import type { HarnessInsights } from './core/agent-insights'
import { emptyState, packState, type AgentState } from './core/agents'
import { resolveStateDir, writeStateFile } from './node/state-file'
import { readAccountState, writeAccountState, OPENROUTER_STATE_FILE, DEEPSEEK_STATE_FILE } from './node/account-state'
import { AGENT_KINDS } from './core/agent-registry'
import { AGENT_SETTINGS_FALSE, claudeLine, codexTurn, enabledMap, jsonResponse, loadFixture, makeOpenCodeCredentialDb, piLine, withHome, type HomeScope } from '../tests/helpers'

// The agents are on unless switched off, and would read this machine's own session files: every test starts with them off.
// Each host gets a throwaway agent-state directory; the test hooks restore the environment and remove it.
const allStateDirs: string[] = []
const testStateDirs = new AsyncLocalStorage<string[]>()
let activeStateDirs: string[] | undefined
const test = (name: string, run: () => unknown): Promise<void> => baseTest(name, async () => {
  const savedStateDir = process.env.FISHBONE_STATE_DIR
  const ownStateDirs: string[] = []
  activeStateDirs = ownStateDirs
  try {
    await testStateDirs.run(ownStateDirs, run)
  } finally {
    for (const dir of ownStateDirs) rmSync(dir, { recursive: true, force: true })
    if (savedStateDir === undefined) delete process.env.FISHBONE_STATE_DIR
    else process.env.FISHBONE_STATE_DIR = savedStateDir
    activeStateDirs = undefined
  }
})
// A pending worker write can finish after its test wrapper; remove fixture paths once the suite settles too.
after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  for (const dir of allStateDirs) rmSync(dir, { recursive: true, force: true })
})

// Each test may point FISHBONE_STATE_DIR at its own folder before mounting (resolution is at call time).
type HostOptions = NonNullable<Parameters<typeof baseMockHost>[0]>
const mockHost = (opts: HostOptions = {}): ReturnType<typeof baseMockHost> => {
  const stateDir = mkdtempSync(join(tmpdir(), 'fishbone-state-'))
  const ownerDirs = testStateDirs.getStore() ?? activeStateDirs
  ownerDirs?.push(stateDir)
  allStateDirs.push(stateDir)
  process.env.FISHBONE_STATE_DIR = stateDir
  return baseMockHost({ ...opts, settings: { ...AGENT_SETTINGS_FALSE, ...(opts.settings ?? {}) } })
}

const MGMT = 'sk-or-v1-fake-management-key'
const QUERY = { range: '30d', measure: 'cost' } as const

// Fixture keys with the first two stamped as used just now (the real fixture dates age out).
function recentKeys(bump = 0, byokDaily = 0): unknown {
  const body = loadFixture('keys') as { data: { usage: number; last_used_at: string | null }[] }
  const data = body.data.map((k, i) => (i < 2 ? { ...k, usage: Math.max(k.usage, 1) + bump, byok_usage_daily: i === 0 ? byokDaily : 0, last_used_at: new Date(Date.now()).toISOString() } : { ...k, last_used_at: null }))
  return { data }
}

// Keep the fixture's newest completed day at yesterday, independent of the test run date.
function recentActivity(scale = 1): unknown {
  const body = loadFixture('activity') as { data: { date: string; usage: number; byok_usage_inference: number }[] }
  const latest = Math.max(...body.data.map((r) => Date.parse(r.date.slice(0, 10) + 'T00:00:00Z')))
  const yesterday = Date.parse(new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) + 'T00:00:00Z')
  return { data: body.data.map((r) => ({ ...r, usage: r.usage * scale, byok_usage_inference: r.byok_usage_inference * scale, date: new Date(Date.parse(r.date.slice(0, 10) + 'T00:00:00Z') + yesterday - latest).toISOString().slice(0, 10) })) }
}

// Routes by path; `managementKey: false` makes /key report a regular key, `fail` makes every call 401.
function fakeFetch(opts: { managementKey?: boolean; fail?: boolean; failKeyActivity?: boolean; keyCalls?: string[]; usageBump?: number; byokDaily?: number; activityScale?: number; emptyActivity?: boolean; gate?: Promise<void>; networkDown?: boolean } = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const path = url.pathname.replace('/api/v1', '')
    if (opts.networkDown) throw new TypeError('fetch failed')
    if (opts.fail) return jsonResponse({}, 401)
    if (opts.gate && path === '/credits') await opts.gate
    const hash = url.searchParams.get('api_key_hash')
    if (path === '/activity' && hash) {
      opts.keyCalls?.push(hash)
      if (opts.failKeyActivity) return jsonResponse({}, 500)
    }
    const body =
      path === '/key'
        ? { data: { ...(loadFixture('key-mgmt') as { data: object }).data, is_management_key: opts.managementKey ?? true } }
        : path === '/credits'
          ? loadFixture('credits')
          : path === '/keys'
            ? recentKeys(opts.usageBump, opts.byokDaily)
            : path === '/activity'
              ? opts.emptyActivity
                ? { data: [] }
                : recentActivity(opts.activityScale)
              : null
    return jsonResponse(body, body ? 200 : 404)
  }) as typeof fetch
}

async function withFetch<T>(f: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = f
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

// A worker that already holds a key, refreshed once against the fixtures.
async function connected(settings: Partial<Settings> = {}) {
  const host = mockHost({ secrets: { mgmtKey: MGMT }, settings })
  const worker = await mountWorker(main, { host })
  await withFetch(fakeFetch(), () => worker.request('refresh'))
  return { host, worker }
}

test('is unconfigured until a key is saved, and has no report', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  const status = (await worker.request('status.get')) as Status
  assert.equal(status.configured, false)
  assert.deepEqual(status.accounts, { openrouter: false, deepseek: false })
  assert.equal(status.keyLabel, null)
  assert.equal(await worker.request('report.get', QUERY), null)
})

test('rejects a key that is not a management key and stores nothing', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const res = await withFetch(fakeFetch({ managementKey: false }), () => worker.request('keys.save', { mgmtKey: MGMT }))
  assert.deepEqual(res, {
    ok: false,
    error: 'That key is not a management key. Create one under OpenRouter Settings → Management Keys.',
  })
  assert.deepEqual(host.data().secrets, {})
})

test('saves the key, remembers its masked label, and serves a report without total credits', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const res = await withFetch(fakeFetch(), () => worker.request('keys.save', { mgmtKey: MGMT }))
  assert.equal((res as { ok: boolean }).ok, true)
  assert.equal(host.data().secrets.mgmtKey, MGMT)
  const status = (await worker.request('status.get')) as Status
  assert.equal(status.configured, true)
  assert.equal(status.keyLabel, 'sk-or-v1-abc...xyz')
  const report = (await worker.request('report.get', QUERY)) as Report
  assert.ok(report.balance.remaining > 25 && report.balance.remaining < 26)
  assert.ok(!('totalCredits' in report.balance) && !('totalUsage' in report.balance))
  assert.ok(report.daily.length > 0)
  assert.ok(report.models[0].series.length > 0)
  // The key lives only in secrets.
  assert.ok(!JSON.stringify(host.data().storage).includes(MGMT))
  assert.ok(!JSON.stringify(worker.posts).includes(MGMT))
})

test('a refresh fills in the key label when none was stored', async () => {
  const { worker } = await connected()
  const status = (await worker.request('status.get')) as Status
  assert.equal(status.keyLabel, 'sk-or-v1-abc...xyz')
})

test('connection.test re-verifies the stored key', async () => {
  const { worker } = await connected()
  const ok = await withFetch(fakeFetch(), () => worker.request('connection.test'))
  assert.equal((ok as { ok: boolean }).ok, true)
  const bad = await withFetch(fakeFetch({ fail: true }), () => worker.request('connection.test'))
  assert.equal((bad as { ok: boolean }).ok, false)
  const none = await (await mountWorker(main, { host: mockHost() })).request('connection.test')
  assert.equal((none as { ok: boolean }).ok, false)
})

test('a failed refresh keeps the cached report and marks it stale', async () => {
  const { worker } = await connected()
  const failed = await withFetch(fakeFetch({ fail: true }), () => worker.request('refresh'))
  assert.equal((failed as { ok: boolean }).ok, false)
  const report = (await worker.request('report.get', { range: '7d', measure: 'tokens' })) as Report
  assert.ok(report.stale?.error.includes('rejected this key'), JSON.stringify(report.stale))
})

test('a failed first refresh has no observation and never reports zero spend', async () => {
  const original = Date.now
  Date.now = () => Date.parse('2026-11-30T23:59:00Z')
  try {
    const worker = await mountWorker(main, { host: mockHost({ secrets: { mgmtKey: MGMT } }) })
    const failed = await withFetch(fakeFetch({ fail: true }), () => worker.request('refresh'))
    assert.equal((failed as { ok: boolean }).ok, false)
    assert.equal(await worker.request('report.get', QUERY), null)
    assert.equal(((await worker.request('status.get')) as Status).accountObservedAt.openrouter, null)
    await withFetch(fakeFetch(), () => worker.request('refresh'))
    const report = (await worker.request('report.get', QUERY)) as Report
    assert.equal(report.observedAt, Date.now())
    assert.notEqual(report.tiles.today, null)
  } finally { Date.now = original }
})

test('a fresh DeepSeek read cannot make yesterday’s OpenRouter counter current', async () => {
  const original = Date.now
  let now = Date.parse('2026-11-30T23:59:00Z')
  Date.now = () => now
  try {
    const { worker } = await connected({ lowBalanceUsd: 0 })
    await withFetch(withDeepSeek({ total: '10.00' }), () => worker.request('deepseek.save', { apiKey: DS }))
    now = Date.parse('2026-12-01T00:01:00Z')
    await withFetch(withDeepSeek({ total: '9.00' }), () => worker.request('deepseek.test'))
    const status = (await worker.request('status.get')) as Status
    assert.equal(status.accountObservedAt.openrouter, Date.parse('2026-11-30T23:59:00Z'))
    assert.equal(status.accountObservedAt.deepseek, now)
    const report = (await worker.request('report.get', QUERY)) as Report
    assert.equal(report.generatedAt, now)
    assert.equal(report.observedAt, Date.parse('2026-11-30T23:59:00Z'))
    assert.equal(report.tiles.today, null)
    const month = (await worker.request('report.get', { range: 'month', measure: 'cost' })) as Report
    assert.equal(month.observedAt, report.observedAt, 'changing ranges cannot make the OpenRouter observation newer')
    assert.equal(month.tiles.periods.month, null)
  } finally { Date.now = original }
})

test('a failed refresh across UTC month rollover cannot reuse yesterday spend or alert; recovery refreshes today', async () => {
  const original = Date.now
  let now = Date.parse('2026-11-30T23:59:00Z')
  Date.now = () => now
  try {
    const { host, worker } = await connected({ lowBalanceUsd: 0, dailyBudgetUsd: 0.5 })
    await worker.request('settings.set', { dailyBudgetUsd: 0.001, monthlyBudgetUsd: 0.001 })
    now = Date.parse('2026-12-01T00:01:00Z')
    const failed = await withFetch(fakeFetch({ fail: true }), () => worker.request('refresh'))
    assert.equal((failed as { ok: boolean }).ok, false)
    let report = (await worker.request('report.get', { range: '7d', measure: 'cost' })) as Report
    assert.equal(report.observedAt, Date.parse('2026-11-30T23:59:00Z'))
    assert.equal(report.tiles.today, null)
    assert.equal(report.tiles.monthToDate, null)
    assert.ok(report.daily.some((d) => d.date === '2026-11-30' && !d.partial), 'completed November history remains')
    assert.ok(report.daily.every((d) => d.date !== '2026-12-01'), 'yesterday’s daily counter is not relabeled as December 1')
    const csv = await worker.request('export.csv', { range: '7d', kind: 'daily' }) as { data: string }
    assert.ok(csv.data.includes('"2026-11-30"'))
    assert.ok(!csv.data.includes(',"true","2026-12-01",'), 'the CSV has no current-day data row')
    const budgetAlerts = () => host.callsOf('notifications.show').filter((n) => String((n as { title: string }).title).includes('Daily API budget passed'))
    const monthlyAlerts = () => host.callsOf('notifications.show').filter((n) => String((n as { title: string }).title).includes('Monthly API budget warning'))
    assert.equal(budgetAlerts().length, 0, 'cached yesterday spend cannot trigger a new day alert')
    assert.equal(monthlyAlerts().length, 0, 'a failed first refresh in the new month cannot alert from the previous month')
    await withFetch(fakeFetch(), () => worker.request('refresh'))
    report = (await worker.request('report.get', { range: '7d', measure: 'cost' })) as Report
    assert.equal(report.observedAt, now)
    assert.ok(report.tiles.today !== null && report.tiles.today >= 0)
    assert.equal(budgetAlerts().length, 1, 'a fresh current-day counter can trigger the daily alert')
    assert.equal(monthlyAlerts().length, 1, 'a fresh current-month counter can trigger the monthly alert')
  } finally { Date.now = original }
})

test('settings.set clamps values, persists them, and settings.get reads them back', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  const out = (await worker.request('settings.set', {
    refreshMinutes: 9999,
    lowBalanceUsd: -3,
    dailyBudgetUsd: 12.5,
    notifications: false,
  })) as Settings
  assert.equal(out.refreshMinutes, 120)
  assert.equal(out.lowBalanceUsd, 0)
  assert.equal(out.dailyBudgetUsd, 12.5)
  assert.equal(out.notifications, false)
  assert.deepEqual(await worker.request('settings.get'), out)
})

test('includeByok setting changes the spend in the report', async () => {
  const { worker } = await connected()
  const on = (await worker.request('report.get', QUERY)) as Report
  await worker.request('settings.set', { includeByok: false })
  const off = (await worker.request('report.get', QUERY)) as Report
  assert.ok(off.tiles.spend <= on.tiles.spend)
})

test('low-balance alert fires once, not on every refresh, and re-arms when settings change', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 30 })
  assert.equal(host.callsOf('notifications.show').length, 1)
  await withFetch(fakeFetch(), () => worker.request('refresh'))
  assert.equal(host.callsOf('notifications.show').length, 1)
  await worker.request('settings.set', { lowBalanceUsd: 31 })
  await withFetch(fakeFetch(), () => worker.request('refresh'))
  assert.equal(host.callsOf('notifications.show').length, 2)
})

test('no notification above the threshold, or with notifications off', async () => {
  const quiet = await connected({ lowBalanceUsd: 5 })
  assert.equal(quiet.host.callsOf('notifications.show').length, 0)
  const off = await connected({ lowBalanceUsd: 30, notifications: false })
  assert.equal(off.host.callsOf('notifications.show').length, 0)
})

test('daily budget alert fires once per day', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 0, dailyBudgetUsd: 0.001 })
  const budgetAlerts = () =>
    host.callsOf('notifications.show').filter((c) => String((c as { title: string }).title).includes('budget')).length
  assert.equal(budgetAlerts(), 1)
  await withFetch(fakeFetch(), () => worker.request('refresh'))
  assert.equal(budgetAlerts(), 1)
})

test('keys.clear wipes keys, label and cached data', async () => {
  const { host, worker } = await connected()
  assert.deepEqual(await worker.request('keys.clear'), { ok: true })
  assert.deepEqual(host.data().secrets, {})
  assert.deepEqual(host.data().storage, {})
})

test('per-key activity is fetched for recently used keys, and only again when usage or the day changes', async () => {
  const calls: string[] = []
  const host = mockHost({ secrets: { mgmtKey: MGMT } })
  const worker = await mountWorker(main, { host })
  await withFetch(fakeFetch({ keyCalls: calls }), () => worker.request('refresh'))
  assert.equal(calls.length, 2) // only the two recently used keys
  const report = (await worker.request('report.get', QUERY)) as Report
  assert.ok(report.keys.filter((k) => k.spend !== null && k.spend > 0).length >= 1)
  await withFetch(fakeFetch({ keyCalls: calls }), () => worker.request('refresh'))
  assert.equal(calls.length, 2) // unchanged usage, same day: no refetch
  await withFetch(fakeFetch({ keyCalls: calls, usageBump: 1 }), () => worker.request('refresh'))
  assert.equal(calls.length, 4) // usage changed: both refetched
})

test('a burst of manual refreshes shares one account write', async () => {
  const host = mockHost({ secrets: { mgmtKey: MGMT } })
  const worker = await mountWorker(main, { host })
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const calls: string[] = []
  const fake = fakeFetch({ gate })
  const tracked = (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new URL(String(input)).pathname)
    return fake(input, init)
  }
  const first = withFetch(tracked as typeof fetch, () => worker.request('refresh'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const burst = Array.from({ length: 8 }, () => worker.request('refresh'))
  release()
  await Promise.all([first, ...burst])
  assert.equal(calls.filter((path) => path.endsWith('/credits')).length, 1)
  const stored = await readAccountState<{ snapshots: unknown[] }>(resolveStateDir(), OPENROUTER_STATE_FILE)
  assert.equal(stored!.snapshots.length, 1)
})

test('a failing per-key request does not fail the refresh', async () => {
  const host = mockHost({ secrets: { mgmtKey: MGMT } })
  const worker = await mountWorker(main, { host })
  const res = await withFetch(fakeFetch({ failKeyActivity: true }), () => worker.request('refresh'))
  assert.deepEqual(res, { ok: true })
  const report = (await worker.request('report.get', { range: '30d', measure: 'cost' })) as Report
  assert.ok(report.keys.some((k) => k.spend === null))
})

test('banner colour and vivid default to purple and quiet, save valid choices and ignore others', async () => {
  const { worker } = await connected({})
  const get = async () => (await worker.request('settings.get')) as Settings
  assert.equal((await get()).bannerColor, 'purple')
  assert.equal((await get()).bannerVivid, false)
  const out = (await worker.request('settings.set', { bannerColor: 'gold', bannerVivid: true })) as Settings
  assert.equal(out.bannerColor, 'gold')
  assert.equal(out.bannerVivid, true)
  assert.equal(((await worker.request('settings.set', { bannerColor: 'neon' as never })) as Settings).bannerColor, 'gold')
  assert.equal((await get()).bannerColor, 'gold')
})

test('BYOK daily totals reach the report and the daily budget alert', async () => {
  const { host, worker } = await connected({ dailyBudgetUsd: 2, includeByok: true })
  await withFetch(fakeFetch({ byokDaily: 3 }), () => worker.request('refresh'))
  const on = (await worker.request('report.get', QUERY)) as Report
  assert.ok(on.tiles.today! >= 3)
  assert.equal(host.callsOf('notifications.show').filter((n) => (n as { title: string }).title.toLowerCase().includes('daily api budget')).length, 1)
  await worker.request('settings.set', { includeByok: false })
  const off = (await worker.request('report.get', QUERY)) as Report
  assert.ok(Math.abs(on.tiles.today! - off.tiles.today! - 3) < 1e-9)
})

test('CSV export follows the requested range and BYOK setting and contains no management key', async () => {
  const { worker } = await connected()
  const on = await worker.request('export.csv', { range: '7d', kind: 'daily' }) as { data: string; suggestedName: string }
  assert.ok(on.suggestedName.includes('daily-7d'))
  assert.ok(on.data.includes('"7d"'))
  assert.ok(!JSON.stringify(on).includes(MGMT))
  await worker.request('settings.set', { includeByok: false })
  const off = await worker.request('export.csv', { range: '7d', kind: 'daily' }) as { data: string }
  assert.notEqual(on.data, off.data)
  await assert.rejects(() => worker.request('export.csv', { range: 'bad', kind: 'daily' } as never), /Invalid export/)
  await assert.rejects(() => worker.request('export.csv', { range: '7d', kind: 'bad' } as never), /Invalid export/)
})

test('CSV export requires a report', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  await assert.rejects(() => worker.request('export.csv', { range: '7d', kind: 'daily' }), /No usage data/)
})

test('monthly budget is optional, validated and included in reports', async () => {
  const { worker } = await connected()
  assert.equal(((await worker.request('report.get', QUERY)) as Report).monthlyBudgetUsd, 0)
  await worker.request('settings.set', { monthlyBudgetUsd: 42.5 })
  assert.equal(((await worker.request('report.get', QUERY)) as Report).monthlyBudgetUsd, 42.5)
  await worker.request('settings.set', { monthlyBudgetUsd: -1 })
  assert.equal(((await worker.request('settings.get')) as Settings).monthlyBudgetUsd, 0)
})

test('monthly budget alerts on projection, deduplicates, recovers and respects notifications off', async () => {
  const original = Date.now
  Date.now = () => Date.parse('2026-11-10T12:00:00Z')
  try {
    const { host, worker } = await connected({ lowBalanceUsd: 0 })
    const refresh = () => withFetch(fakeFetch(), () => worker.request('refresh'))
    const alerts = () => host.callsOf('notifications.show').filter((c) => (c as { title: string }).title.toLowerCase().includes('monthly api budget'))
    const r = await worker.request('report.get', QUERY) as Report
    const limit = (r.tiles.monthToDate! + r.tiles.monthProjected!) / 2
    assert.ok(r.tiles.monthToDate! < limit && r.tiles.monthProjected! > limit)
    await worker.request('settings.set', { monthlyBudgetUsd: limit || 0.001 })
    await refresh()
    assert.equal(alerts().length, 1)
    await refresh()
    assert.equal(alerts().length, 1)
    await worker.request('settings.set', { monthlyBudgetUsd: 1_000_000 })
    await refresh()
    await worker.request('settings.set', { monthlyBudgetUsd: 0.001 })
    await refresh()
    assert.equal(alerts().length, 2)
    const quiet = await connected({ monthlyBudgetUsd: 0.001, notifications: false })
    assert.equal(quiet.host.callsOf('notifications.show').length, 0)
  } finally { Date.now = original }
})

test('monthly budget alert fires again in a new UTC month', async () => {
  const original = Date.now
  let now = Date.parse('2026-11-30T12:00:00Z')
  Date.now = () => now
  try {
    const { host, worker } = await connected({ monthlyBudgetUsd: 0.001, lowBalanceUsd: 0 })
    const alerts = () => host.callsOf('notifications.show').filter((c) => (c as { title: string }).title.toLowerCase().includes('monthly api budget'))
    assert.equal(alerts().length, 1)
    now = Date.parse('2026-12-01T00:01:00Z')
    await withFetch(fakeFetch(), () => worker.request('refresh'))
    assert.equal(alerts().length, 2)
  } finally { Date.now = original }
})

test('monthly forecast alerts re-arm after recovery without re-sending the low-balance alert', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 30 })
  await worker.request('settings.set', { monthlyBudgetUsd: 10 })
  const refresh = (activityScale: number) => withFetch(fakeFetch({ activityScale }), () => worker.request('refresh'))
  const monthly = () => host.callsOf('notifications.show').filter((c) => (c as { title: string }).title.toLowerCase().includes('monthly api budget')).length
  await refresh(100)
  assert.equal(monthly(), 1)
  await refresh(0)
  await refresh(100)
  assert.equal(monthly(), 2)
  assert.equal(host.callsOf('notifications.show').filter((c) => (c as { title: string }).title.includes('credits low')).length, 1)
})

test('old stored history is pruned on refresh', async () => {
  const old = { date: '2020-01-01', model: 'm', endpoint: 'e', usage: 1, byokUsage: 0, requests: 1, prompt: 1, completion: 1, reasoning: 0, cached: 0 }
  const host = mockHost({ secrets: { mgmtKey: MGMT }, storage: { rows: [old] } })
  const worker = await mountWorker(main, { host })
  await withFetch(fakeFetch(), () => worker.request('refresh'))
  const state = await readAccountState<{ rows: { date: string }[] }>(resolveStateDir(), OPENROUTER_STATE_FILE)
  const rows = state!.rows
  assert.ok(rows.length > 0 && rows.every((r) => r.date > '2020-01-01'))
})

test('legacy account history is migrated intact before the old quota-bound values are removed', async () => {
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const row = { date: yesterday, model: 'saved-model', endpoint: 'saved-endpoint', usage: 2, byokUsage: 1, requests: 3, prompt: 4, completion: 5, reasoning: 0, cached: 1 }
  const host = mockHost({ secrets: { mgmtKey: MGMT }, storage: {
    cache: { credits: { totalCredits: 50, totalUsage: 10 }, keys: [] }, rows: [row], snapshots: [], keyRows: { savedHash: [row] }, keyFetch: { savedHash: { usage: 1, day: new Date().toISOString().slice(0, 10) } }, keyAgents: { savedHash: 'Codex' },
  } })
  const worker = await mountWorker(main, { host })
  const report = await worker.request('report.get', QUERY) as Report
  assert.ok(report.daily.some((d) => d.total === 3), 'the pre-upgrade daily spend remains visible')
  assert.deepEqual(host.data().storage.rows, undefined, 'the legacy rows are removed after migration')
  const persisted = await readAccountState<{ rows: typeof row[]; keyRows: Record<string, typeof row[]>; keyAgents: Record<string, string> }>(resolveStateDir(), OPENROUTER_STATE_FILE)
  assert.deepEqual(persisted!.rows, [row])
  assert.deepEqual(persisted!.keyRows.savedHash, [row])
  assert.equal(persisted!.keyAgents.savedHash, 'Codex')
})

test('two quick settings changes both apply, and a non-threshold change does not re-arm alerts', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 30 })
  assert.equal(host.callsOf('notifications.show').length, 1)
  const [a, b] = (await Promise.all([
    worker.request('settings.set', { notifications: false }),
    worker.request('settings.set', { includeByok: false }),
  ])) as Settings[]
  assert.equal(a.notifications, false)
  assert.equal(b.includeByok, false)
  const final = (await worker.request('settings.get')) as Settings
  assert.equal(final.notifications, false) // neither write clobbered the other
  assert.equal(final.includeByok, false)
  await worker.request('settings.set', { includeByok: false }) // not a threshold
  await worker.request('settings.set', { notifications: true })
  await withFetch(fakeFetch(), () => worker.request('refresh'))
  assert.equal(host.callsOf('notifications.show').length, 1) // still the one from before
})

test('only the changed settings are written', async () => {
  const { host, worker } = await connected()
  const before = host.callsOf('settings.set').length
  await worker.request('settings.set', { dailyBudgetUsd: 7 })
  assert.equal(host.callsOf('settings.set').length - before, 1)
})

test('replacing the key with another account\'s key discards the old account\'s data', async () => {
  const { host, worker } = await connected()
  assert.ok((await readAccountState<{ rows: unknown[] }>(resolveStateDir(), OPENROUTER_STATE_FILE))!.rows.length > 0)
  await withFetch(fakeFetch({ emptyActivity: true }), () => worker.request('keys.save', { mgmtKey: 'sk-or-v1-another-account-key' }))
  assert.deepEqual((await readAccountState<{ rows: unknown[] }>(resolveStateDir(), OPENROUTER_STATE_FILE))!.rows, []) // no leftovers from the first account
  assert.equal(host.data().secrets.mgmtKey, 'sk-or-v1-another-account-key')
})

test('a refresh still running when the key is cleared cannot bring the data back', async () => {
  const host = mockHost({ secrets: { mgmtKey: MGMT } })
  const worker = await mountWorker(main, { host })
  let release: () => void = () => undefined
  const gate = new Promise<void>((r) => (release = r))
  await withFetch(fakeFetch({ gate }), async () => {
    const slow = worker.request('refresh') // blocked on /credits
    await worker.request('keys.clear')
    release()
    await slow
  })
  assert.deepEqual(host.data().secrets, {})
  assert.deepEqual(host.data().storage, {})
})

test('a notification that fails does not turn a good refresh into a failed one', async () => {
  const host = mockHost({
    secrets: { mgmtKey: MGMT },
    settings: { lowBalanceUsd: 30 },
    capabilities: ['storage:own', 'secrets:own', 'settings:own'], // notifications:show is missing
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await withFetch(fakeFetch(), () => worker.request('refresh')), { ok: true })
  const status = (await worker.request('status.get')) as Status
  assert.equal(status.lastError, null)
  assert.ok(status.lastRefreshAt !== null)
  assert.equal((host.data().storage.alerts as { lowFired: boolean }).lowFired, true) // saved, so no retry spam
})

// ---- the optional DeepSeek account ----

const DS = 'sk-deepseek-test-key-1234'
// OpenRouter from the fixtures, plus DeepSeek's balance endpoint with a settable total.
function withDeepSeek(state: { total: string; status?: number; calls?: number; gate?: Promise<void> }): typeof fetch {
  const or = fakeFetch()
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.host === 'api.deepseek.com') {
      state.calls = (state.calls ?? 0) + 1
      if (state.gate) await state.gate
      if (state.status) return jsonResponse({}, state.status)
      return jsonResponse({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: state.total, granted_balance: '0.00', topped_up_balance: state.total }] })
    }
    return or(input, init)
  }) as typeof fetch
}

test('DeepSeek saves and alerts while OpenRouter activity is stalled', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 10 })
  await withFetch(withDeepSeek({ total: '12.50' }), () => worker.request('deepseek.save', { apiKey: DS }))
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const openRouter = fakeFetch({ gate })
  const deepSeek = withDeepSeek({ total: '8.25' })
  const fetchWithStalledOpenRouter: typeof fetch = ((input, init) => {
    const url = new URL(String(input))
    return url.host === 'api.deepseek.com'
      ? deepSeek(input, init)
      : openRouter(input, init)
  }) as typeof fetch
  const pending = withFetch(fetchWithStalledOpenRouter, () => worker.request('refresh'))
  let observed = 0
  try {
    for (let i = 0; i < 100; i++) {
      observed = ((await worker.request('deepseek.get')) as DeepSeekView).balances[0].total
      if (observed === 8.25) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(observed, 8.25)
    assert.ok(host.callsOf('notifications.show').some((call) => String((call as { title: string }).title).includes('DeepSeek balance low')))
  } finally {
    release()
  }
  const result = await pending as { ok: boolean; accounts?: { deepseek: { ok: boolean } } }
  assert.equal(result.ok, true)
  assert.equal(result.accounts?.deepseek.ok, true)
})

test('OpenRouter saves while the DeepSeek balance is stalled', async () => {
  const { worker } = await connected({ lowBalanceUsd: 0 })
  await withFetch(withDeepSeek({ total: '12.50' }), () => worker.request('deepseek.save', { apiKey: DS }))
  const before = (await worker.request('report.get', QUERY)) as Report
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const openRouter = fakeFetch({ activityScale: 3 })
  const deepSeek = withDeepSeek({ total: '8.25', gate })
  const fetchWithStalledDeepSeek: typeof fetch = ((input, init) =>
    new URL(String(input)).host === 'api.deepseek.com' ? deepSeek(input, init) : openRouter(input, init)) as typeof fetch
  const pending = withFetch(fetchWithStalledDeepSeek, () => worker.request('refresh'))
  let spend = before.tiles.spend
  try {
    for (let i = 0; i < 100; i++) {
      spend = ((await worker.request('report.get', QUERY)) as Report).tiles.spend
      if (spend > before.tiles.spend) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(spend > before.tiles.spend)
  } finally {
    release()
  }
  const result = await pending as { ok: boolean; accounts?: { openrouter: { ok: boolean } } }
  assert.equal(result.ok, true)
  assert.equal(result.accounts?.openrouter.ok, true)
})

test('a provider storage failure preserves its last good state while its sibling saves', async () => {
  const { worker } = await connected({ lowBalanceUsd: 0 })
  await withFetch(withDeepSeek({ total: '12.50' }), () => worker.request('deepseek.save', { apiKey: DS }))
  const blockAccountFile = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const file = join(resolveStateDir(), name)
    const backup = `${file}.test-backup`
    renameSync(file, backup)
    mkdirSync(file)
    try {
      return await run()
    } finally {
      rmdirSync(file)
      renameSync(backup, file)
    }
  }

  const openRouterFailure = await blockAccountFile(OPENROUTER_STATE_FILE, () =>
    withFetch(withDeepSeek({ total: '10.00' }), () => worker.request('refresh')),
  ) as { ok: boolean; accounts?: { openrouter: { ok: boolean; error?: string }; deepseek: { ok: boolean } } }
  assert.equal(openRouterFailure.ok, true)
  assert.equal(openRouterFailure.accounts?.openrouter.ok, false)
  assert.ok(openRouterFailure.accounts?.openrouter.error?.includes("Couldn't save OpenRouter data"))
  assert.equal(((await worker.request('deepseek.get')) as DeepSeekView).balances[0].total, 10)
  assert.equal((await worker.request('report.get', QUERY) as Report).stale?.error.includes("Couldn't save OpenRouter data"), true)

  const deepSeekFailure = await blockAccountFile(DEEPSEEK_STATE_FILE, () => {
    const openRouter = fakeFetch({ activityScale: 2 })
    const deepSeek = withDeepSeek({ total: '8.00' })
    const both: typeof fetch = ((input, init) =>
      new URL(String(input)).host === 'api.deepseek.com' ? deepSeek(input, init) : openRouter(input, init)) as typeof fetch
    return withFetch(both, () => worker.request('refresh'))
  }) as { ok: boolean; accounts?: { openrouter: { ok: boolean }; deepseek: { ok: boolean; error?: string } } }
  assert.equal(deepSeekFailure.ok, true)
  assert.equal(deepSeekFailure.accounts?.openrouter.ok, true)
  assert.equal(deepSeekFailure.accounts?.deepseek.ok, false)
  assert.ok(deepSeekFailure.accounts?.deepseek.error?.includes("Couldn't save DeepSeek data"))
  const view = (await worker.request('deepseek.get')) as DeepSeekView
  assert.equal(view.balances[0].total, 10)
  assert.ok(view.error?.includes("Couldn't save DeepSeek data"))
})

test('DeepSeek stays hidden until a key is saved', async () => {
  const { worker } = await connected()
  assert.equal(await worker.request('deepseek.get'), null)
})

test('a DeepSeek key is verified, stored as a secret and shown masked with its balance', async () => {
  const { host, worker } = await connected()
  const ds = { total: '12.50' }
  const res = await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  assert.deepEqual(res, { ok: true, label: 'sk-…1234' })
  assert.equal(host.data().secrets.deepseekKey, DS)
  assert.ok(!JSON.stringify(host.data().storage).includes(DS))
  const view = (await worker.request('deepseek.get')) as DeepSeekView
  assert.equal(view.label, 'sk-…1234')
  assert.equal(view.available, true)
  assert.equal(view.balances[0].total, 12.5)
  assert.equal(view.balances[0].burnPerDay, null) // one reading is not enough for a rate
})

test('a rejected DeepSeek key leaves the existing account history usable', async () => {
  const { host, worker } = await connected()
  const ds = { total: '12.50' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  ds.total = '10.00'
  await later(1, () => withFetch(withDeepSeek(ds), () => worker.request('refresh')))
  const before = (await worker.request('deepseek.get')) as DeepSeekView
  const res = await withFetch(withDeepSeek({ total: '1', status: 401 }), () => worker.request('deepseek.save', { apiKey: DS }))
  assert.deepEqual(res, { ok: false, error: 'DeepSeek rejected this key. It may be mistyped or revoked.' })
  assert.equal(host.data().secrets.deepseekKey, DS)
  assert.deepEqual((await worker.request('deepseek.get')) as DeepSeekView, before)
})

test('a failed DeepSeek secret write leaves the prior account history usable', async () => {
  const now = Date.now()
  const today = new Date(now).toISOString().slice(0, 10)
  const host = mockHost({
    secrets: { deepseekKey: DS },
    storage: {
      dsLabel: 'sk-…1234',
      dsCache: { available: true, balances: [{ currency: 'USD', total: 10, granted: 0, toppedUp: 10 }], at: now },
      dsSnapshots: [
        { t: now - 120_000, currency: 'USD', total: 12.5 },
        { t: now - 60_000, currency: 'USD', total: 10 },
      ],
      dsDays: { USD: { [today]: { spent: 2.5, toppedUp: 0 } } },
    },
    results: { 'secrets.set': () => { throw new Error('secure store unavailable') } },
  })
  const worker = await mountWorker(main, { host })
  const res = await withFetch(withDeepSeek({ total: '10.00' }), () => worker.request('deepseek.save', { apiKey: DS }))
  assert.equal((res as { ok: boolean }).ok, false)
  assert.equal(host.data().secrets.deepseekKey, DS)
  const view = (await worker.request('deepseek.get')) as DeepSeekView
  assert.deepEqual(view.balances[0].history.map((p) => p.total), [12.5, 10])
  assert.equal(view.balances[0].stats.daily.at(-1)?.spent, 2.5)
})

test('saving the same DeepSeek key keeps balance history and daily spend', async () => {
  const { host, worker } = await connected()
  const ds = { total: '12.50' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  ds.total = '10.00'
  await later(1, () => withFetch(withDeepSeek(ds), () => worker.request('refresh')))
  await later(2, () => withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: ` ${DS} ` })))
  const afterSave = ((await worker.request('deepseek.get')) as DeepSeekView).balances[0]
  assert.deepEqual(afterSave.history.map((p) => p.total), [12.5, 10, 10])
  assert.equal(afterSave.stats.daily.at(-1)?.spent, 2.5)

  await later(3, () => withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS })))
  const afterRepeat = ((await worker.request('deepseek.get')) as DeepSeekView).balances[0]
  assert.equal(afterRepeat.stats.daily.at(-1)?.spent, 2.5)
  const persistedDs = await readAccountState<{ snapshots: { total: number }[] }>(resolveStateDir(), DEEPSEEK_STATE_FILE)
  assert.equal(persistedDs!.snapshots.filter((s) => s.total === 12.5).length, 1)
})

test('changing DeepSeek keys starts separate balance history', async () => {
  const { host, worker } = await connected()
  await withFetch(withDeepSeek({ total: '12.50' }), () => worker.request('deepseek.save', { apiKey: DS }))
  const nextKey = 'sk-deepseek-another-test-key-5678'
  await later(1, () => withFetch(withDeepSeek({ total: '20.00' }), () => worker.request('deepseek.save', { apiKey: nextKey })))
  const view = (await worker.request('deepseek.get')) as DeepSeekView
  assert.equal(host.data().secrets.deepseekKey, nextKey)
  assert.deepEqual(view.balances[0].history.map((p) => p.total), [20])
  assert.equal(view.balances[0].stats.daily.at(-1)?.spent, 0)
})

test('a DeepSeek refresh already in flight cannot restore the previous account after a key change', async () => {
  const { worker } = await connected()
  await withFetch(withDeepSeek({ total: '12.50' }), () => worker.request('deepseek.save', { apiKey: DS }))
  let releaseOldRead!: () => void
  let markOldReadStarted!: () => void
  const oldReadStarted = new Promise<void>((resolve) => { markOldReadStarted = resolve })
  const oldReadGate = new Promise<void>((resolve) => { releaseOldRead = resolve })
  const nextKey = 'sk-deepseek-another-test-key-5678'
  const or = fakeFetch()
  const fetchWithGate = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.host === 'api.deepseek.com') {
      const auth = new Headers(init?.headers).get('authorization')
      if (auth === `Bearer ${DS}`) {
        markOldReadStarted()
        await oldReadGate
        return jsonResponse({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '10.00', granted_balance: '0.00', topped_up_balance: '10.00' }] })
      }
      return jsonResponse({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '20.00', granted_balance: '0.00', topped_up_balance: '20.00' }] })
    }
    return or(input, init)
  }) as typeof fetch
  const pending = withFetch(fetchWithGate, () => worker.request('deepseek.test'))
  await oldReadStarted
  await later(1, () => withFetch(fetchWithGate, () => worker.request('deepseek.save', { apiKey: nextKey })))
  releaseOldRead()
  await pending
  const view = (await worker.request('deepseek.get')) as DeepSeekView
  assert.equal(view.balances[0].total, 20)
  assert.deepEqual(view.balances[0].history.map((p) => p.total), [20])
})

test('refreshes read the DeepSeek balance, and its failures do not fail the refresh', async () => {
  const { worker } = await connected()
  const ds = { total: '12.50', calls: 0 }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  ds.total = '11.00'
  await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  assert.equal(((await worker.request('deepseek.get')) as DeepSeekView).balances[0].total, 11)
  const down = { total: '0', status: 503 }
  const res = await withFetch(withDeepSeek(down), () => worker.request('refresh'))
  assert.equal((res as { ok: boolean }).ok, true)
  const view = (await worker.request('deepseek.get')) as DeepSeekView
  assert.equal(view.balances[0].total, 11) // the last good reading stays
  assert.ok(view.error?.includes('DeepSeek had a problem'))
})

test('removing the DeepSeek key forgets the key and everything read with it', async () => {
  const { host, worker } = await connected()
  await withFetch(withDeepSeek({ total: '5' }), () => worker.request('deepseek.save', { apiKey: DS }))
  assert.deepEqual(await worker.request('deepseek.clear'), { ok: true })
  assert.equal(host.data().secrets.deepseekKey, undefined)
  assert.ok(!Object.keys(host.data().storage).some((k) => k.startsWith('ds')))
  assert.equal(await worker.request('deepseek.get'), null)
})

test('testing the DeepSeek connection re-reads the balance and reports failures', async () => {
  const { worker } = await connected()
  assert.deepEqual(await worker.request('deepseek.test'), { ok: false, error: 'No DeepSeek key saved.' })
  const ds = { total: '9.00' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  ds.total = '8.50'
  assert.deepEqual(await withFetch(withDeepSeek(ds), () => worker.request('deepseek.test')), { ok: true })
  assert.equal(((await worker.request('deepseek.get')) as DeepSeekView).balances[0].total, 8.5)
  const bad = await withFetch(withDeepSeek({ total: '1', status: 401 }), () => worker.request('deepseek.test'))
  assert.deepEqual(bad, { ok: false, error: 'DeepSeek rejected this key. It may be mistyped or revoked.' })
})

// ---- DeepSeek balance history and low-balance alert ----

test('the DeepSeek view carries its readings, oldest first, for a sparkline', async () => {
  const { worker } = await connected()
  const ds = { total: '12.50' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  ds.total = '12.00'
  await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  const h = ((await worker.request('deepseek.get')) as DeepSeekView).balances[0].history
  assert.deepEqual(h.map((p) => p.total), [12.5, 12])
  assert.ok(h[0].t < h[1].t)
})

test('a low DeepSeek balance notifies once, and again only after it recovered', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 5 })
  const ds = { total: '3.00' }
  const titles = () => host.callsOf('notifications.show').map((c) => String((c as { title: string }).title)).filter((t) => t.includes('DeepSeek'))
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  assert.deepEqual(titles(), ['DeepSeek balance low'])
  await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  assert.equal(titles().length, 1) // not once per poll
  ds.total = '20.00'
  await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  ds.total = '2.00'
  await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  assert.equal(titles().length, 2)
})

test('DeepSeek alerts respect the notifications switch', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 5, notifications: false })
  const ds = { total: '1.00' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  assert.equal(host.callsOf('notifications.show').length, 0)
})

test('a source switched off is out of every alert, and the switch is a real setting', async () => {
  const low = await connected({ lowBalanceUsd: 30, showOpenrouter: false })
  assert.equal(low.host.callsOf('notifications.show').length, 0, 'OpenRouter is off: its low credits say nothing')
  const budget = await connected({ lowBalanceUsd: 0, dailyBudgetUsd: 0.001, showOpenrouter: false })
  assert.equal(budget.host.callsOf('notifications.show').length, 0, 'and its spend does not count toward a budget')
  const { host, worker } = await connected({ lowBalanceUsd: 5, showDeepseek: false })
  const ds = { total: '1.00' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  assert.equal(host.callsOf('notifications.show').filter((c) => String((c as { title: string }).title).includes('DeepSeek')).length, 0)
  const s = (await worker.request('settings.get')) as Settings
  assert.equal(s.showDeepseek, false)
  assert.equal(s.showOpenrouter, true)
  assert.equal(((await worker.request('settings.set', { showOpenrouter: false, showDeepseek: true })) as Settings).showOpenrouter, false)
  assert.equal(((await worker.request('settings.get')) as Settings).showDeepseek, true)
  // The key and its data stay: switching back on needs nothing from the person.
  assert.ok(((await worker.request('report.get', QUERY)) as Report | null) !== null)
})

// ---- labelling a key with the agent that uses it ----

test('a key can be labelled with its agent, and the label shows in the report', async () => {
  const { worker } = await connected()
  const first = ((await worker.request('report.get', QUERY)) as Report).keys[0]
  assert.equal(first.agent, null)
  assert.deepEqual(await worker.request('key.setAgent', { hash: first.hash, agent: '  Claude   Code ' }), { ok: true, agent: 'Claude Code' })
  const keys = ((await worker.request('report.get', QUERY)) as Report).keys
  assert.equal(keys.find((k) => k.hash === first.hash)?.agent, 'Claude Code')
  assert.equal(keys.filter((k) => k.agent).length, 1)
  assert.deepEqual(await worker.request('key.setAgent', { hash: first.hash, agent: '' }), { ok: true, agent: null })
  assert.equal(((await worker.request('report.get', QUERY)) as Report).keys.find((k) => k.hash === first.hash)?.agent, null)
})

test('an agent label is capped, and a malformed key id is refused', async () => {
  const { worker } = await connected()
  const first = ((await worker.request('report.get', QUERY)) as Report).keys[0]
  const res = (await worker.request('key.setAgent', { hash: first.hash, agent: 'x'.repeat(100) })) as { agent: string }
  assert.equal(res.agent.length, 40)
  await assert.rejects(() => worker.request('key.setAgent', { hash: '../evil', agent: 'x' }))
})

test('labels go when the account changes, since they belong to its keys', async () => {
  const { host, worker } = await connected()
  const first = ((await worker.request('report.get', QUERY)) as Report).keys[0]
  await worker.request('key.setAgent', { hash: first.hash, agent: 'Codex' })
  await withFetch(fakeFetch(), () => worker.request('keys.save', { mgmtKey: 'sk-or-v1-another-account-key' }))
  assert.equal(host.data().storage.keyAgents, undefined)
})

// ---- DeepSeek Stats: worked out from how the balance moves ----

test('DeepSeek Stats count drops as spend and rises as top-ups, and survive a restart of the view', async () => {
  const { host, worker } = await connected()
  const ds = { total: '12.50' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  for (const total of ['12.00', '22.00', '21.50']) {
    ds.total = total
    await withFetch(withDeepSeek(ds), () => worker.request('refresh'))
  }
  const stats = ((await worker.request('deepseek.get')) as DeepSeekView).balances[0].stats
  assert.equal(stats.daily.at(-1)?.spent, 1)
  assert.equal(stats.spentMonth, 1)
  assert.equal(stats.spent7d, 1)
  assert.equal(stats.toppedUp30d, 10)
  assert.ok(stats.trackedSince)
  // An account tracked before daily records existed gets them rebuilt from its readings.
  const stored = await readAccountState<Record<string, unknown> & { snapshots: unknown[] }>(resolveStateDir(), DEEPSEEK_STATE_FILE)
  delete stored!.days
  await writeAccountState(resolveStateDir(), DEEPSEEK_STATE_FILE, stored)
  const again = ((await worker.request('deepseek.get')) as DeepSeekView).balances[0].stats
  assert.equal(again.spentMonth, 1)
})

test('removing the DeepSeek key also forgets its daily records', async () => {
  const { host, worker } = await connected()
  await withFetch(withDeepSeek({ total: '5' }), () => worker.request('deepseek.save', { apiKey: DS }))
  assert.ok((await readAccountState(resolveStateDir(), DEEPSEEK_STATE_FILE)) !== null)
  await worker.request('deepseek.clear')
  assert.equal(await readAccountState(resolveStateDir(), DEEPSEEK_STATE_FILE), null)
  assert.equal((host.data().storage as Record<string, unknown>).dsDays, undefined)
})

// ---- OpenRouter and DeepSeek as equals: either account alone is enough ----

// Readings in the same millisecond replace each other, so these tests move the clock between them.
async function later<T>(minutes: number, run: () => Promise<T>): Promise<T> {
  const original = Date.now
  const shifted = original() + minutes * 60_000
  Date.now = () => shifted
  try {
    return await run()
  } finally {
    Date.now = original
  }
}

test('a DeepSeek key alone counts as connected, and status says which accounts are', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  await withFetch(withDeepSeek({ total: '12.50' }), () => worker.request('deepseek.save', { apiKey: DS }))
  const status = (await worker.request('status.get')) as Status
  assert.equal(status.configured, true)
  assert.deepEqual(status.accounts, { openrouter: false, deepseek: true })
  assert.equal(await worker.request('report.get', QUERY), null) // OpenRouter's report needs OpenRouter
})

test('with only DeepSeek, a refresh reads its balance', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const ds = { total: '12.50' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  ds.total = '10.00'
  const res = await later(1, () => withFetch(withDeepSeek(ds), () => worker.request('refresh')))
  assert.deepEqual(res, { ok: true })
  assert.equal(((await worker.request('deepseek.get')) as DeepSeekView).balances[0].total, 10)
})

test('with only DeepSeek, a failed read makes the refresh fail with its reason', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  await withFetch(withDeepSeek({ total: '5' }), () => worker.request('deepseek.save', { apiKey: DS }))
  const res = await withFetch(withDeepSeek({ total: '5', status: 503 }), () => worker.request('refresh'))
  assert.equal((res as { ok: boolean }).ok, false)
  assert.ok((res as { error: string }).error.includes('DeepSeek had a problem'))
})

test('on start, a DeepSeek-only account is read without waiting for the timer', async () => {
  const host = mockHost({ secrets: { deepseekKey: DS } })
  const ds = { total: '7.25', calls: 0 }
  await withFetch(withDeepSeek(ds), async () => {
    await mountWorker(main, { host })
    await new Promise((r) => setTimeout(r, 50))
  })
  assert.ok((ds.calls ?? 0) >= 1, 'DeepSeek was read on start')
})

test('the daily budget counts both accounts: DeepSeek spend can tip it over', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 0 })
  const today = ((await worker.request('report.get', QUERY)) as Report).tiles.today!
  await worker.request('settings.set', { dailyBudgetUsd: Math.round((today + 1) * 100) / 100 })
  const budgetAlerts = () => host.callsOf('notifications.show').filter((c) => String((c as { title: string }).title).includes('budget'))
  const ds = { total: '12.50' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  await later(1, () => withFetch(withDeepSeek(ds), () => worker.request('refresh')))
  assert.equal(budgetAlerts().length, 0, 'OpenRouter alone is under the budget')
  ds.total = '10.00'
  await later(2, () => withFetch(withDeepSeek(ds), () => worker.request('refresh')))
  assert.equal(budgetAlerts().length, 1, 'with DeepSeek\'s $2.50 it is over')
  assert.ok(String((budgetAlerts()[0] as { body: string }).body).includes('DeepSeek'), 'the alert says DeepSeek is counted')
})

test('combined monthly budget alerts are evaluated once per completed provider cycle', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 0 })
  let balance = '100.00'
  const fetchBoth = () => withFetch(withDeepSeek({ get total() { return balance } }), () => worker.request('refresh'))
  await withFetch(withDeepSeek({ total: balance }), () => worker.request('deepseek.save', { apiKey: DS }))
  balance = '90.00'
  await fetchBoth()

  const or = await worker.request('report.get', QUERY) as Report
  const ds = (await worker.request('deepseek.get')) as DeepSeekView
  const orMonth = Math.max(or.tiles.monthToDate!, or.tiles.monthProjected ?? 0)
  const dsMonth = Math.max(ds.balances[0].stats.spentMonth ?? 0, ds.balances[0].stats.projectedMonth ?? 0)
  assert.ok(orMonth > 0 && dsMonth > 0)
  assert.ok(orMonth < orMonth + dsMonth && dsMonth < orMonth + dsMonth)
  const budget = (Math.max(orMonth, dsMonth) + orMonth + dsMonth) / 2
  assert.ok(orMonth < budget && dsMonth < budget && orMonth + dsMonth > budget)
  await worker.request('settings.set', { monthlyBudgetUsd: budget })

  const alerts = () => host.callsOf('notifications.show').filter((c) => String((c as { title: string }).title).includes('Monthly API budget warning'))
  await fetchBoth()
  assert.equal(alerts().length, 1)
  await fetchBoth()
  assert.equal(alerts().length, 1, 'the monthly fired marker survives the next partial provider publication')
})

test('banner style is a real setting: quiet by default, coloured on request, anything else ignored', async () => {
  const { worker } = await connected()
  assert.equal(((await worker.request('settings.get')) as Settings).bannerStyle, 'quiet')
  assert.equal(((await worker.request('settings.set', { bannerStyle: 'coloured' })) as Settings).bannerStyle, 'coloured')
  assert.equal(((await worker.request('settings.set', { bannerStyle: 'loud' as never })) as Settings).bannerStyle, 'coloured')
})

// ---- Claude Code and Codex usage, read from their session files ----

// Writes one Claude Code line, one Codex turn and a sign-in into the throwaway home a test runs in.
const agentFiles = (h: HomeScope): void => {
  const today = new Date().toISOString().slice(0, 11) + '08:00:00.000Z'
  writeFileSync(join(h.paths.claude, 's.jsonl'), JSON.stringify(claudeLine({ id: 'm1', at: today, input: 1_000_000, output: 0, text: 'PRIVATE' })) + '\n')
  writeFileSync(join(h.paths.codex, 'r.jsonl'), codexTurn({ at: today, input: 1_000_000, output: 0 }))
  // A sign-in in the throwaway home, so Claude's limits are never looked for in this machine's real Keychain.
  writeFileSync(join(h.home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: Date.now() + 3_600_000 } }))
}

type AgentsReply = { enabled: Record<string, boolean>; scanning: unknown; scannedAt: number | null; agents: { kind: string; today: { cost: number; via?: number }; insights?: HarnessInsights }[] }
async function untilScanned(worker: { request: (n: string, i?: unknown) => Promise<unknown> }, kinds: number): Promise<AgentsReply> {
  for (let i = 0; i < 200; i++) {
    const v = (await worker.request('agents.get')) as AgentsReply
    if (v.agents.length === kinds && !v.scanning && v.scannedAt) return v
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('the session files were never read')
}
const costOfAgent = (v: AgentsReply, kind: string) => v.agents.find((a) => a.kind === kind)?.today.cost

test('Claude Code and Codex are on unless switched off: with no setting stored, both are read', async () => {
  await withHome(async (h) => {
    // A host with no agent settings stored, as a fresh install has before Orca fills in the defaults.
    const host = baseMockHost({ secrets: { mgmtKey: MGMT } })
    const worker = await mountWorker(main, { host })
    await withFetch(fakeFetch(), async () => {
      const v = await untilScanned(worker, 6)
      assert.deepEqual(v.enabled, enabledMap(AGENT_KINDS))
      assert.equal(costOfAgent(v, 'codex'), 1)
    })
  }, agentFiles)
})

test('an agent that is switched off is not read, and nothing is kept when both are off', async () => {
  const { host, worker } = await connected()
  const view = (await worker.request('agents.get')) as AgentsReply
  assert.deepEqual(view.enabled, enabledMap([]))
  assert.deepEqual(view.agents, [])
  assert.deepEqual(Object.keys(host.data().storage as Record<string, unknown>).filter((k) => k.startsWith('agentState')), [])
})

test('each agent is read while its own setting is on, and forgotten when it goes off', async () => {
  await withHome(async (h) => {
    const { host, worker } = await connected()
    // The persisted agent state: the cache file first, plus any legacy storage parts still around.
    const stored = () => {
      const fromStorage = JSON.stringify(Object.entries(host.data().storage as Record<string, unknown>).filter(([k]) => k.startsWith('agentState')))
      let fromFile = ''
      try {
        fromFile = readFileSync(join(process.env.FISHBONE_STATE_DIR ?? '', 'agent-state.json'), 'utf8')
      } catch { /* no state file saved yet */ }
      return fromStorage + fromFile
    }
    await worker.request('settings.set', { codexUsage: true })
    let view = await untilScanned(worker, 1)
    assert.deepEqual(view.enabled, enabledMap(['codex']))
    assert.equal(costOfAgent(view, 'codex'), 1)
    assert.ok(!stored().includes('claude-sonnet-5-5'), "Claude's files were not read")
    assert.ok(!stored().includes('PRIVATE'), 'message text is never stored')
    await withFetch(async () => new Response('{}', { status: 401 }), async () => {
      await worker.request('settings.set', { claudeUsage: true })
      view = await untilScanned(worker, 2)
    })
    assert.equal(costOfAgent(view, 'claude'), 2)
    assert.equal(costOfAgent(view, 'codex'), 1)
    // Turning Claude off forgets Claude only.
    await worker.request('settings.set', { claudeUsage: false })
    view = (await worker.request('agents.get')) as AgentsReply
    assert.deepEqual(view.agents.map((a) => a.kind), ['codex'])
    assert.ok(!stored().includes('claude-sonnet-5-5'), 'what was read for Claude is gone')
    assert.ok(stored().includes('gpt-6.1-terra'))
    // Both off: nothing is kept at all.
    await worker.request('settings.set', { codexUsage: false })
    assert.deepEqual(((await worker.request('agents.get')) as AgentsReply).enabled, enabledMap([]))
    assert.deepEqual(Object.keys(host.data().storage as Record<string, unknown>).filter((k) => k.startsWith('agentState')), [])
  }, agentFiles)
})

test('each returned AgentView carries typed insights with its retained daily history', async () => {
  await withHome(async (h) => {
    const { worker } = await connected()
    await worker.request('settings.set', { codexUsage: true })
    const view = await untilScanned(worker, 1)
    const codex = view.agents[0]
    const today = new Date().toISOString().slice(0, 10)
    assert.equal(codex.insights?.kind, 'codex')
    assert.equal(codex.insights?.today, today)
    assert.equal(codex.insights?.trackedSince, today)
    assert.equal(codex.insights?.trackedThrough, today)
    assert.equal(codex.insights?.days, 1)
    assert.equal(codex.insights?.periods.today.cost, 1)
    assert.equal(codex.insights?.periods.all.cost, 1)
    assert.deepEqual(codex.insights?.daily.map((d) => [d.date, d.cost]), [[today, 1]])
    assert.deepEqual(codex.insights?.periods.today.models.map((m) => m.model), ['gpt-6.1-terra'])
  }, agentFiles)
})

// ---- Claude's real limits, asked of Anthropic whenever Claude Code is shown ----

type LimitsReply = AgentsReply & { limitsError: string | null }
async function untilLimits(worker: { request: (n: string, i?: unknown) => Promise<unknown> }, done: (v: LimitsReply) => boolean) {
  for (let i = 0; i < 200; i++) {
    const v = (await worker.request('agents.get')) as LimitsReply
    if (done(v)) return v
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('the limits never came')
}
type Win = { inferred: boolean; usedPercent: number | null }
const claudeWins = (v: AgentsReply) => ((v.agents.find((a) => a.kind === 'claude') as unknown as { windows: Win[] }).windows)
test("Claude's limits come from Anthropic, with the sign-in from Claude Code, and the sign-in is never kept", async () => {
  await withHome(async (h) => {
    const calls: { url: string; auth: string | null }[] = []
    const f = (async (u: string, init?: RequestInit) => {
      if (!String(u).includes('anthropic')) return new Response('{}')
      calls.push({ url: String(u), auth: new Headers(init?.headers).get('authorization') })
      return new Response(JSON.stringify({ five_hour: { utilization: 25, resets_at: new Date(Date.now() + 3_600_000).toISOString() }, seven_day: { utilization: 50, resets_at: new Date(Date.now() + 86_400_000).toISOString() } }))
    }) as unknown as typeof fetch
    await withFetch(f, async () => {
      const { host, worker } = await connected()
      await worker.request('settings.set', { claudeUsage: true })
      const v = await untilLimits(worker, (x) => x.agents.length === 1 && claudeWins(x)[0]?.inferred === false)
      assert.equal(claudeWins(v)[0].usedPercent, 25)
      assert.equal(claudeWins(v).length, 2)
      assert.equal(v.limitsError, null)
      assert.deepEqual(calls.map((c) => c.url), ['https://api.anthropic.com/api/oauth/usage'])
      assert.equal(calls[0].auth, 'Bearer tok')
      assert.ok(!JSON.stringify(host.data()).includes('Bearer') && !JSON.stringify(host.data().storage).includes('"tok"'))
      // Switching Claude Code off drops them.
      await worker.request('settings.set', { claudeUsage: false })
      assert.equal(((await worker.request('agents.get')) as LimitsReply).limitsError, null)
    })
  }, agentFiles)
})

test('Codex alone never asks Anthropic anything', async () => {
  await withHome(async (h) => {
    const urls: string[] = []
    const f = (async (u: string) => { urls.push(String(u)); return new Response('{}') }) as unknown as typeof fetch
    await withFetch(f, async () => {
      const { worker } = await connected()
      await worker.request('settings.set', { codexUsage: true })
      await untilScanned(worker, 1)
      assert.equal(urls.filter((u) => u.includes('anthropic')).length, 0)
    })
  }, agentFiles)
})

test('when Anthropic turns the sign-in down, the panel is told why and keeps the worked-out window', async () => {
  await withHome(async (h) => {
    const f = (async (u: string) => (String(u).includes('anthropic') ? new Response('{}', { status: 401 }) : new Response('{}'))) as unknown as typeof fetch
    await withFetch(f, async () => {
      const { worker } = await connected()
      await worker.request('settings.set', { claudeUsage: true })
      const v = await untilLimits(worker, (x) => x.limitsError !== null && !x.scanning && x.scannedAt !== null && claudeWins(x).length > 0)
      assert.match(v.limitsError as string, /Claude Code/)
      assert.equal(claudeWins(v)[0].inferred, true)
    })
  }, agentFiles)
})

// ---- OMP, OpenCode and OpenCode Go ----

test('OMP is read from its session files, and the spend that went through OpenRouter is told apart', async () => {
  await withHome(async (h) => {
    const dir = join(h.paths.omp, '--p--')
    mkdirSync(dir, { recursive: true })
    const at = new Date().toISOString().slice(0, 11) + '09:00:00.000Z'
    const line = (id: string, provider: string, cost: number) => piLine({ id, at, model: 'm', provider, input: 1000, output: 100, cost })
    writeFileSync(join(dir, 's.jsonl'), line('a', 'openai', 0.5) + line('b', 'openrouter', 0.25))
    const { worker } = await connected()
    await worker.request('settings.set', { ompUsage: true })
    const v = await untilScanned(worker, 1) as AgentsReply & { present: Record<string, boolean>; agents: { kind: string; today: { cost: number; via: number } }[] }
    assert.equal(v.agents[0].kind, 'omp')
    assert.equal(v.agents[0].today.cost, 0.75)
    assert.equal(v.agents[0].today.via, 0.25)
    assert.equal(v.present.omp, true)
    assert.equal(v.present.opencode, false)
  }, agentFiles)
})

test('Pi is read on its own from its session files, apart from OMP', async () => {
  await withHome(async (h) => {
    const piDir = join(h.paths.pi, '--p--')
    const ompDir = join(h.paths.omp, '--p--')
    mkdirSync(piDir, { recursive: true })
    mkdirSync(ompDir, { recursive: true })
    const at = new Date().toISOString().slice(0, 11) + '09:00:00.000Z'
    const line = (id: string, provider: string, cost: number) => piLine({ id, at, model: 'm', provider, input: 1000, output: 100, cost })
    writeFileSync(join(piDir, 's.jsonl'), line('a', 'openai', 0.4) + line('b', 'openrouter', 0.1))
    writeFileSync(join(ompDir, 's.jsonl'), line('a', 'openai', 0.7))
    const { worker } = await connected()
    await worker.request('settings.set', { piUsage: true, ompUsage: true })
    const v = await untilScanned(worker, 2) as AgentsReply & { present: Record<string, boolean>; agents: { kind: string; today: { cost: number; via: number } }[] }
    const pi = v.agents.find((a) => a.kind === 'pi'), omp = v.agents.find((a) => a.kind === 'omp')
    // The same message id in OMP is OMP's, and both harnesses' spend is counted in full.
    assert.equal(pi?.today.cost, 0.5)
    assert.equal(pi?.today.via, 0.1)
    assert.equal(omp?.today.cost, 0.7)
    assert.equal(v.present.pi, true)
    // Turning Pi off forgets it; turning it back on counts its recent sessions again through the persisted state.
    await worker.request('settings.set', { piUsage: false })
    await worker.request('settings.set', { piUsage: true })
    const back = await untilScanned(worker, 2) as AgentsReply & { agents: { kind: string; today: { cost: number } }[] }
    assert.equal(back.agents.find((a) => a.kind === 'pi')?.today.cost, 0.5)
  }, agentFiles)
})

test("OpenCode Go limits are asked with the sign-in OpenCode keeps, which is never stored or given to the panel", async () => {
  await withHome(async (h) => {
    const db = await makeOpenCodeCredentialDb(h.paths.opencode, [
      { value: { type: 'oauth', access: 'GO-SECRET', refresh: 'RT-SECRET', expires: Date.now() + 3_600_000 }, active: 1 },
    ])
    if (!db) return
    db.close()
    const calls: { url: string; auth: string | null }[] = []
    let status = 200
    const f = (async (u: string, init?: RequestInit) => {
      if (!String(u).includes('opencode.ai')) return new Response('{}')
      calls.push({ url: String(u), auth: new Headers(init?.headers).get('authorization') })
      return new Response(JSON.stringify({ usage: { rolling: { status: 'ok', percent: 30, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }, weekly: { status: 'ok', percent: 10, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }, monthly: { status: 'ok', percent: 5, resetsAt: new Date(Date.now() + 864_000_000).toISOString() } } }), { status })
    }) as unknown as typeof fetch
    await withFetch(f, async () => {
      const { host, worker } = await connected()
      type V = { go: { error: string | null; none: boolean }; present: Record<string, boolean>; agents: { kind: string; windows: { label: string; usedPercent: number }[] }[] }
      // No Go subscription on this account: nothing to show, and no error either.
      status = 403
      await worker.request('settings.set', { opencodeUsage: true })
      await worker.request('agents.scan')
      await new Promise((r) => setTimeout(r, 150))
      const none = (await worker.request('agents.get')) as unknown as V
      assert.equal(none.go.none, true)
      assert.equal(none.go.error, null)
      status = 200
      await worker.request('agents.scan')
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(calls.at(-1)?.url, 'https://opencode.ai/inference/go/v1/usage')
      assert.equal(calls.at(-1)?.auth, 'Bearer GO-SECRET')
      const v = (await worker.request('agents.get')) as unknown as V
      assert.equal(v.go.none, false)
      assert.deepEqual(v.agents.find((a) => a.kind === 'opencode')?.windows.map((w) => [w.label, w.usedPercent]), [['5-hour', 30], ['Weekly', 10], ['Monthly', 5]])
      // The token is not in anything the panel can read, nor in what the plugin stores.
      assert.ok(!JSON.stringify(v).includes('SECRET'))
      assert.ok(!JSON.stringify(worker.posts).includes('SECRET'))
      assert.ok(!JSON.stringify(host.data()).includes('SECRET'))
    })
  }, agentFiles)
})

// ---- the agent state file: legacy storage parts migrate to it, and the file wins over them ----

/** A saved state whose only history is today's Codex tokens (1M input tokens price at $1 for this model). */
const codexState = (input: number): AgentState => {
  const st = emptyState()
  const today = new Date().toISOString().slice(0, 10)
  st.days.codex[today] = { 'gpt-6.1-terra': { input, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 1 } }
  return st
}

/** The mock-storage shape an older worker saved a state in: a head saying how many parts, and the parts. */
const legacyStorageFor = (st: AgentState): Record<string, string | { parts: number }> => {
  const parts = packState(st)
  const storage: Record<string, string | { parts: number }> = { agentState: { parts: parts.length } }
  parts.forEach((part, i) => { storage[`agentState.${i}`] = part })
  return storage
}

const agentStateKeys = (host: { data: () => { storage: unknown } }): string[] =>
  Object.keys(host.data().storage as Record<string, unknown>).filter((k) => k.startsWith('agentState'))

test('a legacy storage agent state migrates to the state file and leaves storage', async () => {
  await withHome(async (h) => {
    const host = mockHost({ storage: legacyStorageFor(codexState(1_000_000)), settings: { codexUsage: true } })
    const stateDir = join(h.home, 'state')
    process.env.FISHBONE_STATE_DIR = stateDir
    const worker = await mountWorker(main, { host })
    const view = await untilScanned(worker, 1)
    assert.equal(costOfAgent(view, 'codex'), 1, 'the legacy totals are served')
    const today = new Date().toISOString().slice(0, 10)
    const saved = JSON.parse(readFileSync(join(stateDir, 'agent-state.json'), 'utf8')) as AgentState
    assert.equal(saved.days.codex[today]['gpt-6.1-terra'].input, 1_000_000, 'the state file now holds the legacy state')
    assert.deepEqual(agentStateKeys(host), [], 'the legacy parts and head are deleted after the file write')
  })
})

test('an agent state file wins over legacy storage parts, which are removed on load', async () => {
  await withHome(async (h) => {
    const host = mockHost({ storage: legacyStorageFor(codexState(1_000_000)), settings: { codexUsage: true } })
    const stateDir = join(h.home, 'state')
    process.env.FISHBONE_STATE_DIR = stateDir
    await writeStateFile(stateDir, codexState(2_000_000))
    const worker = await mountWorker(main, { host })
    const view = await untilScanned(worker, 1)
    assert.equal(costOfAgent(view, 'codex'), 2, 'the file state wins over the legacy parts')
    const today = new Date().toISOString().slice(0, 10)
    const saved = JSON.parse(readFileSync(join(stateDir, 'agent-state.json'), 'utf8')) as AgentState
    assert.equal(saved.days.codex[today]['gpt-6.1-terra'].input, 2_000_000, 'the file state is what the scan saved back')
    assert.deepEqual(agentStateKeys(host), [], 'the legacy parts are removed')
  })
})

test('cleanup finds orphaned agent parts across gaps without touching other storage', async () => {
  await withHome(async (h) => {
    const storage = { 'agentState.2': 'old', 'agentState.51': 'tail', 'agentState.other': 'keep', unrelated: 'keep' }
    const host = mockHost({ storage, settings: { codexUsage: true } })
    const stateDir = join(h.home, 'state')
    process.env.FISHBONE_STATE_DIR = stateDir
    await writeStateFile(stateDir, codexState(2_000_000))
    const worker = await mountWorker(main, { host })
    assert.equal(costOfAgent(await untilScanned(worker, 1), 'codex'), 2)
    assert.deepEqual(agentStateKeys(host), ['agentState.other'])
    assert.equal(host.data().storage.unrelated, 'keep')
  })
})

test('when the state file cannot be written, a legacy agent state is still served and kept', async () => {
  await withHome(async (h) => {
    const host = mockHost({ storage: legacyStorageFor(codexState(1_000_000)), settings: { codexUsage: true } })
    // A regular file where the state directory should be: every state-file write fails.
    const bogusDir = join(h.home, 'not-a-dir')
    writeFileSync(bogusDir, 'x')
    process.env.FISHBONE_STATE_DIR = bogusDir
    const worker = await mountWorker(main, { host })
    // The scan cannot save, so scannedAt may never land; wait until it has either landed or errored.
    let view: (AgentsReply & { error: string | null }) | null = null
    for (let i = 0; i < 200; i++) {
      view = (await worker.request('agents.get')) as AgentsReply & { error: string | null }
      if (view.agents.length === 1 && !view.scanning && (view.scannedAt || view.error)) break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(view)
    assert.equal(costOfAgent(view!, 'codex'), 1, 'the legacy state is still served from memory')
    assert.ok(agentStateKeys(host).length > 0, 'the legacy parts are retained when the migration write fails')
  })
})

// Pause after a refresh has loaded its starting state, while it fetches per-key activity.
function gatedKeyActivity(): { fetch: typeof fetch; started: Promise<void>; release: () => void } {
  let start!: () => void
  let release!: () => void
  const started = new Promise<void>((resolve) => { start = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const base = fakeFetch({ usageBump: 1, emptyActivity: true })
  let blocked = false
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (!blocked && url.pathname.endsWith('/activity') && url.searchParams.has('api_key_hash')) {
      blocked = true
      start()
      await gate
    }
    return base(input, init)
  }) as typeof globalThis.fetch
  return { fetch, started, release }
}

test('a label edited during per-key fetch survives the refresh commit', async () => {
  const { worker } = await connected()
  const first = ((await worker.request('report.get', QUERY)) as Report).keys[0]
  const gated = gatedKeyActivity()
  await withFetch(gated.fetch, async () => {
    const refresh = worker.request('refresh')
    await gated.started
    await worker.request('key.setAgent', { hash: first.hash, agent: 'Codex' })
    gated.release()
    await refresh
  })
  assert.equal(((await worker.request('report.get', QUERY)) as Report).keys.find((k) => k.hash === first.hash)?.agent, 'Codex')
})

test('disconnect during per-key fetch cannot restore migrated account data', async () => {
  const { host, worker } = await connected()
  const gated = gatedKeyActivity()
  await withFetch(gated.fetch, async () => {
    const refresh = worker.request('refresh')
    await gated.started
    await worker.request('keys.clear')
    gated.release()
    await refresh
  })
  assert.deepEqual(host.data().secrets, {})
  assert.equal(await readAccountState(resolveStateDir(), OPENROUTER_STATE_FILE), null)
  assert.equal(await worker.request('report.get', QUERY), null)
})

test('replacement during per-key fetch cannot merge or wipe the new account', async () => {
  const { host, worker } = await connected()
  const first = ((await worker.request('report.get', QUERY)) as Report).keys[0]
  await worker.request('key.setAgent', { hash: first.hash, agent: 'old account' })
  const gated = gatedKeyActivity()
  await withFetch(gated.fetch, async () => {
    const oldRefresh = worker.request('refresh')
    await gated.started
    const replacement = worker.request('keys.save', { mgmtKey: 'sk-or-v1-new-account' })
    for (let i = 0; i < 100 && host.data().secrets.mgmtKey !== 'sk-or-v1-new-account'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(host.data().secrets.mgmtKey, 'sk-or-v1-new-account')
    gated.release()
    await Promise.all([oldRefresh, replacement])
  })
  const state = await readAccountState<{ rows: unknown[]; keyAgents: Record<string, string> }>(resolveStateDir(), OPENROUTER_STATE_FILE)
  assert.deepEqual(state!.rows, [])
  assert.deepEqual(state!.keyAgents, {})
  assert.equal(host.data().secrets.mgmtKey, 'sk-or-v1-new-account')
})

test('a rejected replacement secret preserves the previous OpenRouter history', async () => {
  const host = mockHost({
    secrets: { mgmtKey: MGMT },
    results: { 'secrets.set': () => { throw new Error('secure store unavailable') } },
  })
  const worker = await mountWorker(main, { host })
  await withFetch(fakeFetch(), () => worker.request('refresh'))
  const before = await readAccountState(resolveStateDir(), OPENROUTER_STATE_FILE)
  const result = await withFetch(fakeFetch(), () => worker.request('keys.save', { mgmtKey: 'sk-or-v1-new-account' }))
  assert.equal((result as { ok: boolean }).ok, false)
  assert.equal(host.data().secrets.mgmtKey, MGMT)
  assert.deepEqual(await readAccountState(resolveStateDir(), OPENROUTER_STATE_FILE), before)
})

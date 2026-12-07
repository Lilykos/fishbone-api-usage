// Runs src/worker.ts over a mock host with OpenRouter faked at the fetch boundary.
import { assert, mockHost as baseMockHost, mountWorker, test } from 'orca/testing'
// @ts-ignore node typings are not shipped with Orca's test kit
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { tmpdir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's test kit
import { join } from 'node:path'
import * as main from './worker'
import type { DeepSeekView, Report, Settings, Status } from './protocol'

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../tests/fixtures/${name}.json`, import.meta.url), 'utf8'))

// The agents are on unless switched off, and would read this machine's own session files: every test starts with them off.
type HostOptions = NonNullable<Parameters<typeof baseMockHost>[0]>
const mockHost = (opts: HostOptions = {}): ReturnType<typeof baseMockHost> => baseMockHost({ ...opts, settings: { claudeUsage: false, codexUsage: false, opencodeUsage: false, ompUsage: false, ...(opts.settings ?? {}) } })

const MGMT = 'sk-or-v1-fake-management-key'
const QUERY = { range: '30d', measure: 'cost' } as const

// Fixture keys with the first two stamped as used just now (the real fixture dates age out).
function recentKeys(bump = 0, byokDaily = 0): unknown {
  const body = fixture('keys') as { data: { usage: number; last_used_at: string | null }[] }
  const data = body.data.map((k, i) => (i < 2 ? { ...k, usage: Math.max(k.usage, 1) + bump, byok_usage_daily: i === 0 ? byokDaily : 0, last_used_at: new Date(Date.now()).toISOString() } : { ...k, last_used_at: null }))
  return { data }
}

// Keep the fixture's newest completed day at yesterday, independent of the test run date.
function recentActivity(scale = 1): unknown {
  const body = fixture('activity') as { data: { date: string; usage: number; byok_usage_inference: number }[] }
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
    if (opts.fail) return new Response('{}', { status: 401 })
    if (opts.gate && path === '/credits') await opts.gate
    const hash = url.searchParams.get('api_key_hash')
    if (path === '/activity' && hash) {
      opts.keyCalls?.push(hash)
      if (opts.failKeyActivity) return new Response('{}', { status: 500 })
    }
    const body =
      path === '/key'
        ? { data: { ...(fixture('key-mgmt') as { data: object }).data, is_management_key: opts.managementKey ?? true } }
        : path === '/credits'
          ? fixture('credits')
          : path === '/keys'
            ? recentKeys(opts.usageBump, opts.byokDaily)
            : path === '/activity'
              ? opts.emptyActivity
                ? { data: [] }
                : recentActivity(opts.activityScale)
              : null
    return new Response(JSON.stringify(body), { status: body ? 200 : 404 })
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

const lastBar = (host: ReturnType<typeof mockHost>) =>
  host.callsOf('statusBar.update').at(-1) as { text?: string; tone?: string; visible?: boolean; tooltip?: string }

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
  assert.ok(lastBar(host).text?.endsWith(' today'))
  // The key lives only in secrets, and the total never reaches the status bar.
  assert.ok(!JSON.stringify(host.data().storage).includes(MGMT))
  assert.ok(!JSON.stringify(worker.posts).includes(MGMT))
  assert.ok(!(lastBar(host).tooltip ?? '').includes('100')) // the total credits never appear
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

test('status bar tone follows the low-balance threshold, and hides when turned off', async () => {
  assert.equal(lastBar((await connected({ lowBalanceUsd: 5 })).host).tone, 'neutral')
  assert.equal(lastBar((await connected({ lowBalanceUsd: 40 })).host).tone, 'warning')
  assert.equal(lastBar((await connected({ lowBalanceUsd: 60 })).host).tone, 'danger')
  const { host, worker } = await connected()
  await worker.request('settings.set', { statusBar: false })
  assert.equal(lastBar(host).visible, false)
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

test('a failing per-key request does not fail the refresh', async () => {
  const host = mockHost({ secrets: { mgmtKey: MGMT } })
  const worker = await mountWorker(main, { host })
  const res = await withFetch(fakeFetch({ failKeyActivity: true }), () => worker.request('refresh'))
  assert.deepEqual(res, { ok: true })
  const report = (await worker.request('report.get', { range: '30d', measure: 'cost' })) as Report
  assert.ok(report.keys.some((k) => k.spend === null))
})

test('a rejected key turns the status bar red, and recovers on the next good refresh', async () => {
  const { host, worker } = await connected()
  await withFetch(fakeFetch({ fail: true }), () => worker.request('refresh'))
  assert.equal(lastBar(host).text, 'API Usage · key rejected')
  assert.equal(lastBar(host).tone, 'danger')
  assert.ok(lastBar(host).tooltip?.includes('Replace it in the fishbone API Usage panel'), lastBar(host).tooltip) // the brand name stays lowercase
  await withFetch(fakeFetch(), () => worker.request('refresh'))
  assert.ok(lastBar(host).text?.endsWith(' today'))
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

test('the status bar shows what was spent today, with each account in the tooltip', async () => {
  const { host, worker } = await connected()
  const report = (await worker.request('report.get', QUERY)) as Report
  const bar = lastBar(host)
  assert.equal(bar.text, `API Usage · $${report.tiles.today.toFixed(2)} today`)
  assert.ok(bar.tooltip?.startsWith('OpenRouter: $'), bar.tooltip)
  assert.ok(/^OpenRouter: \$[\d.]+ left · \$[\d.]+ today$/.test(bar.tooltip ?? ''), bar.tooltip)
  assert.ok(!bar.tooltip?.includes('DeepSeek')) // no DeepSeek key, no DeepSeek part
  assert.ok(!bar.tooltip?.includes('\n')) // one line: Orca's tooltips do not break lines
})

test('BYOK daily totals reach the report, status bar and daily budget alert', async () => {
  const { host, worker } = await connected({ dailyBudgetUsd: 2, includeByok: true })
  await withFetch(fakeFetch({ byokDaily: 3 }), () => worker.request('refresh'))
  const on = (await worker.request('report.get', QUERY)) as Report
  assert.ok(on.tiles.today >= 3)
  assert.equal(lastBar(host).text, `API Usage · $${on.tiles.today.toFixed(2)} today`)
  assert.equal(host.callsOf('notifications.show').filter((n) => (n as { title: string }).title.toLowerCase().includes('daily api budget')).length, 1)
  await worker.request('settings.set', { includeByok: false })
  const off = (await worker.request('report.get', QUERY)) as Report
  assert.ok(Math.abs(on.tiles.today - off.tiles.today - 3) < 1e-9)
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
    const limit = (r.tiles.monthToDate + r.tiles.monthProjected!) / 2
    assert.ok(r.tiles.monthToDate < limit && r.tiles.monthProjected! > limit)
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
  const rows = host.data().storage.rows as { date: string }[]
  assert.ok(rows.length > 0 && rows.every((r) => r.date > '2020-01-01'))
})

test('two quick settings changes both apply, and a non-threshold change does not re-arm alerts', async () => {
  const { host, worker } = await connected({ lowBalanceUsd: 30 })
  assert.equal(host.callsOf('notifications.show').length, 1)
  const [a, b] = (await Promise.all([
    worker.request('settings.set', { notifications: false }),
    worker.request('settings.set', { statusBar: false }),
  ])) as Settings[]
  assert.equal(a.notifications, false)
  assert.equal(b.statusBar, false)
  const final = (await worker.request('settings.get')) as Settings
  assert.equal(final.notifications, false) // neither write clobbered the other
  assert.equal(final.statusBar, false)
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
  assert.ok((host.data().storage.rows as unknown[]).length > 0)
  await withFetch(fakeFetch({ emptyActivity: true }), () => worker.request('keys.save', { mgmtKey: 'sk-or-v1-another-account-key' }))
  assert.deepEqual(host.data().storage.rows, []) // no leftovers from the first account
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

test('the status bar says so when the first refresh could not reach OpenRouter', async () => {
  const host = mockHost({ secrets: { mgmtKey: MGMT } })
  const worker = await mountWorker(main, { host })
  await withFetch(fakeFetch({ networkDown: true }), () => worker.request('refresh'))
  assert.equal(lastBar(host).text, 'API Usage · unavailable')
  assert.equal(lastBar(host).tone, 'warning')
  assert.ok(lastBar(host).tooltip?.startsWith('OpenRouter: '), lastBar(host).tooltip)
})

// ---- the optional DeepSeek account ----

const DS = 'sk-deepseek-test-key-1234'
// OpenRouter from the fixtures, plus DeepSeek's balance endpoint with a settable total.
function withDeepSeek(state: { total: string; status?: number; calls?: number }): typeof fetch {
  const or = fakeFetch()
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.host === 'api.deepseek.com') {
      state.calls = (state.calls ?? 0) + 1
      if (state.status) return new Response('{}', { status: state.status })
      return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: state.total, granted_balance: '0.00', topped_up_balance: state.total }] }), { status: 200 })
    }
    return or(input, init)
  }) as typeof fetch
}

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

test('a rejected DeepSeek key is not stored', async () => {
  const { host, worker } = await connected()
  const res = await withFetch(withDeepSeek({ total: '1', status: 401 }), () => worker.request('deepseek.save', { apiKey: DS }))
  assert.deepEqual(res, { ok: false, error: 'DeepSeek rejected this key. It may be mistyped or revoked.' })
  assert.equal(host.data().secrets.deepseekKey, undefined)
  assert.equal(await worker.request('deepseek.get'), null)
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

test('a DeepSeek key adds its line to the status bar tooltip and its dollars to today', async () => {
  const { host, worker } = await connected()
  await withFetch(withDeepSeek({ total: '12.50' }), () => worker.request('deepseek.save', { apiKey: DS }))
  await new Promise((r) => setTimeout(r, 20))
  const bar = lastBar(host)
  assert.ok(bar.tooltip?.split(' | ').some((l) => l.startsWith('DeepSeek: $12.50 left')), bar.tooltip)
  await worker.request('deepseek.clear')
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(!lastBar(host).tooltip?.includes('DeepSeek'))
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
  const stored = host.data().storage as Record<string, unknown>
  delete stored.dsDays
  const again = ((await worker.request('deepseek.get')) as DeepSeekView).balances[0].stats
  assert.equal(again.spentMonth, 1)
})

test('removing the DeepSeek key also forgets its daily records', async () => {
  const { host, worker } = await connected()
  await withFetch(withDeepSeek({ total: '5' }), () => worker.request('deepseek.save', { apiKey: DS }))
  assert.ok((host.data().storage as Record<string, unknown>).dsDays)
  await worker.request('deepseek.clear')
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

test('with only DeepSeek, a refresh reads its balance and the status bar shows its spend', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const ds = { total: '12.50' }
  await withFetch(withDeepSeek(ds), () => worker.request('deepseek.save', { apiKey: DS }))
  ds.total = '10.00'
  const res = await later(1, () => withFetch(withDeepSeek(ds), () => worker.request('refresh')))
  assert.deepEqual(res, { ok: true })
  assert.equal(((await worker.request('deepseek.get')) as DeepSeekView).balances[0].total, 10)
  const bar = lastBar(host)
  assert.equal(bar.text, 'API Usage · $2.50 today')
  assert.equal(bar.visible, true)
  assert.ok(bar.tooltip?.startsWith('DeepSeek: $10.00 left'), bar.tooltip)
  assert.ok(!bar.tooltip?.includes('OpenRouter'), bar.tooltip)
})

test('with only DeepSeek, a failed read makes the refresh fail with its reason', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  await withFetch(withDeepSeek({ total: '5' }), () => worker.request('deepseek.save', { apiKey: DS }))
  const res = await withFetch(withDeepSeek({ total: '5', status: 503 }), () => worker.request('refresh'))
  assert.equal((res as { ok: boolean }).ok, false)
  assert.ok((res as { error: string }).error.includes('DeepSeek had a problem'))
})

test('with no account connected the status bar is hidden', async () => {
  const host = mockHost()
  await mountWorker(main, { host })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(lastBar(host).visible, false)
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
  const today = ((await worker.request('report.get', QUERY)) as Report).tiles.today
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

test('banner style is a real setting: quiet by default, coloured on request, anything else ignored', async () => {
  const { worker } = await connected()
  assert.equal(((await worker.request('settings.get')) as Settings).bannerStyle, 'quiet')
  assert.equal(((await worker.request('settings.set', { bannerStyle: 'coloured' })) as Settings).bannerStyle, 'coloured')
  assert.equal(((await worker.request('settings.set', { bannerStyle: 'loud' as never })) as Settings).bannerStyle, 'coloured')
})

// ---- Claude Code and Codex usage, read from their session files ----

declare const process: { env: Record<string, string | undefined> }

// Points the worker at a throwaway home with one Claude Code line and one Codex update, for the length of `run`.
async function withAgentFiles<T>(run: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'fishbone-worker-agents-'))
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  try {
    const claude = join(home, '.claude', 'projects', 'p')
    const codex = join(home, '.codex', 'sessions', '2026', '12', '05')
    mkdirSync(claude, { recursive: true })
    mkdirSync(codex, { recursive: true })
    const today = new Date().toISOString().slice(0, 11) + '08:00:00.000Z'
    writeFileSync(join(claude, 's.jsonl'), JSON.stringify({ type: 'assistant', timestamp: today, requestId: 'r1', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'PRIVATE' }], usage: { input_tokens: 1_000_000, output_tokens: 0 } } }) + '\n')
    writeFileSync(join(codex, 'r.jsonl'), JSON.stringify({ type: 'turn_context', timestamp: today, payload: { model: 'gpt-6.1-terra' } }) + '\n' + JSON.stringify({ type: 'event_msg', timestamp: today, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 } } } }) + '\n')
    // A sign-in in the throwaway home, so Claude's limits are never looked for in this machine's real Keychain.
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: Date.now() + 3_600_000 } }))
    process.env.HOME = home
    delete process.env.CLAUDE_CONFIG_DIR
    delete process.env.CODEX_HOME
    delete process.env.XDG_CONFIG_HOME
    return await run()
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    rmSync(home, { recursive: true, force: true })
  }
}

type AgentsReply = { enabled: Record<string, boolean>; scanning: unknown; scannedAt: number | null; agents: { kind: string; today: { cost: number } }[] }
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
  await withAgentFiles(async () => {
    // A host with no agent settings stored, as a fresh install has before Orca fills in the defaults.
    const host = baseMockHost({ secrets: { mgmtKey: MGMT } })
    const worker = await mountWorker(main, { host })
    await withFetch(fakeFetch(), async () => {
      const v = await untilScanned(worker, 4)
      assert.deepEqual(v.enabled, { claude: true, codex: true, opencode: true, omp: true })
      assert.equal(costOfAgent(v, 'codex'), 1)
    })
  })
})

test('an agent that is switched off is not read, and nothing is kept when both are off', async () => {
  const { host, worker } = await connected()
  const view = (await worker.request('agents.get')) as AgentsReply
  assert.deepEqual(view.enabled, { claude: false, codex: false, opencode: false, omp: false })
  assert.deepEqual(view.agents, [])
  assert.deepEqual(Object.keys(host.data().storage as Record<string, unknown>).filter((k) => k.startsWith('agentState')), [])
})

test('each agent is read while its own setting is on, and forgotten when it goes off', async () => {
  await withAgentFiles(async () => {
    const { host, worker } = await connected()
    const stored = () => JSON.stringify(Object.entries(host.data().storage as Record<string, unknown>).filter(([k]) => k.startsWith('agentState')))
    await worker.request('settings.set', { codexUsage: true })
    let view = await untilScanned(worker, 1)
    assert.deepEqual(view.enabled, { claude: false, codex: true, opencode: false, omp: false })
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
    assert.deepEqual(((await worker.request('agents.get')) as AgentsReply).enabled, { claude: false, codex: false, opencode: false, omp: false })
    assert.deepEqual(Object.keys(host.data().storage as Record<string, unknown>).filter((k) => k.startsWith('agentState')), [])
  })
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
function signIn(): void {
  const dir = join(process.env.HOME as string, '.claude')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: Date.now() + 3_600_000 } }))
}

test("Claude's limits come from Anthropic, with the sign-in from Claude Code, and the sign-in is never kept", async () => {
  await withAgentFiles(async () => {
    signIn()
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
  })
})

test('Codex alone never asks Anthropic anything', async () => {
  await withAgentFiles(async () => {
    signIn()
    const urls: string[] = []
    const f = (async (u: string) => { urls.push(String(u)); return new Response('{}') }) as unknown as typeof fetch
    await withFetch(f, async () => {
      const { worker } = await connected()
      await worker.request('settings.set', { codexUsage: true })
      await untilScanned(worker, 1)
      assert.equal(urls.filter((u) => u.includes('anthropic')).length, 0)
    })
  })
})

test('when Anthropic turns the sign-in down, the panel is told why and keeps the worked-out window', async () => {
  await withAgentFiles(async () => {
    signIn()
    const f = (async (u: string) => (String(u).includes('anthropic') ? new Response('{}', { status: 401 }) : new Response('{}'))) as unknown as typeof fetch
    await withFetch(f, async () => {
      const { worker } = await connected()
      await worker.request('settings.set', { claudeUsage: true })
      const v = await untilLimits(worker, (x) => x.limitsError !== null && !x.scanning && x.scannedAt !== null && claudeWins(x).length > 0)
      assert.match(v.limitsError as string, /Claude Code/)
      assert.equal(claudeWins(v)[0].inferred, true)
    })
  })
})

// ---- OMP, OpenCode and OpenCode Go ----

test('OMP is read from its session files, and the spend that went through OpenRouter is told apart', async () => {
  await withAgentFiles(async () => {
    const dir = join(process.env.HOME as string, '.omp', 'agent', 'sessions', '--p--')
    mkdirSync(dir, { recursive: true })
    const at = new Date().toISOString().slice(0, 11) + '09:00:00.000Z'
    const line = (id: string, provider: string, cost: number) => JSON.stringify({ type: 'message', id, timestamp: at, message: { role: 'assistant', model: 'm', provider, usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: cost } } } }) + '\n'
    writeFileSync(join(dir, 's.jsonl'), line('a', 'openai', 0.5) + line('b', 'openrouter', 0.25))
    const { worker } = await connected()
    await worker.request('settings.set', { ompUsage: true })
    const v = await untilScanned(worker, 1) as AgentsReply & { present: Record<string, boolean>; agents: { kind: string; today: { cost: number; via: number } }[] }
    assert.equal(v.agents[0].kind, 'omp')
    assert.equal(v.agents[0].today.cost, 0.75)
    assert.equal(v.agents[0].today.via, 0.25)
    assert.equal(v.present.omp, true)
    assert.equal(v.present.opencode, false)
  })
})

test('an OpenCode Go key is checked, kept as a secret, never given back, and the meters show on OpenCode', async () => {
  await withAgentFiles(async () => {
    const calls: { url: string; auth: string | null }[] = []
    let status = 200
    const f = (async (u: string, init?: RequestInit) => {
      if (!String(u).includes('opencode.ai')) return new Response('{}')
      calls.push({ url: String(u), auth: new Headers(init?.headers).get('authorization') })
      return new Response(JSON.stringify({ usage: { rolling: { status: 'ok', percent: 30, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }, weekly: { status: 'ok', percent: 10, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }, monthly: { status: 'ok', percent: 5, resetsAt: new Date(Date.now() + 864_000_000).toISOString() } } }), { status })
    }) as unknown as typeof fetch
    await withFetch(f, async () => {
      const { host, worker } = await connected()
      await worker.request('settings.set', { opencodeUsage: true })
      // A rejected key is not kept.
      status = 401
      const bad = (await worker.request('opencode.connect', { apiKey: 'GO-SECRET' })) as { ok: boolean; error?: string }
      assert.equal(bad.ok, false)
      assert.ok(!(bad.error ?? '').includes('GO-SECRET'))
      assert.equal(((await worker.request('agents.get')) as { go: { connected: boolean } }).go.connected, false)
      status = 200
      assert.deepEqual(await worker.request('opencode.connect', { apiKey: 'GO-SECRET' }), { ok: true })
      assert.equal(calls.at(-1)?.url, 'https://opencode.ai/inference/go/v1/usage')
      assert.equal(calls.at(-1)?.auth, 'Bearer GO-SECRET')
      const v = (await worker.request('agents.get')) as unknown as { go: { connected: boolean; error: string | null }; present: Record<string, boolean>; agents: { kind: string; windows: { label: string; usedPercent: number }[] }[] }
      assert.equal(v.go.connected, true)
      assert.equal(v.present.opencode, true, 'a connected key gives OpenCode its tab even without a database')
      assert.deepEqual(v.agents.find((a) => a.kind === 'opencode')?.windows.map((w) => [w.label, w.usedPercent]), [['5-hour', 30], ['Weekly', 10], ['Monthly', 5]])
      // The key is in the secret store only, and not in anything the panel can read.
      assert.ok(!JSON.stringify(v).includes('GO-SECRET'))
      assert.ok(!JSON.stringify(host.data().storage).includes('GO-SECRET'))
      await worker.request('opencode.disconnect')
      const after = (await worker.request('agents.get')) as { go: { connected: boolean } }
      assert.equal(after.go.connected, false)
    })
  })
})

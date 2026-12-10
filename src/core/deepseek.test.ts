import { test, assert } from 'orca/testing'
import { DeepSeekError, addSnapshots, balanceHistory, burnPerDay, daysFromSnapshots, dsStats, getBalance, maskKey, parseBalance, spentSince } from './deepseek'
import { reply } from '../../tests/helpers'

const H = 3_600_000
const D = 24 * H
const NOW = Date.parse('2026-11-26T12:00:00Z')
const body = { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '12.50', granted_balance: '2.50', topped_up_balance: '10.00' }] }

test('parseBalance reads string amounts as numbers', () => {
  assert.deepEqual(parseBalance(body), { available: true, balances: [{ currency: 'USD', total: 12.5, granted: 2.5, toppedUp: 10 }] })
})

test('parseBalance keeps every currency and skips unreadable rows', () => {
  const out = parseBalance({ is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '110.00' }, { currency: 'USD', total_balance: 'n/a' }] })
  assert.equal(out.available, false)
  assert.deepEqual(out.balances, [{ currency: 'CNY', total: 110, granted: 0, toppedUp: 0 }])
})

test('parseBalance rejects a body without the expected fields', () => {
  assert.throws(() => parseBalance({ balance_infos: [] }), (e: unknown) => e instanceof DeepSeekError)
  assert.throws(() => parseBalance(null), (e: unknown) => e instanceof DeepSeekError)
})

test('getBalance sends the key as a bearer token and maps failures', async () => {
  let auth = ''
  const ok = (async (_: RequestInfo | URL, init?: RequestInit) => {
    auth = String((init?.headers as Record<string, string>).Authorization)
    return new Response(JSON.stringify(body), { status: 200 })
  }) as typeof fetch
  assert.equal((await getBalance('sk-test', ok)).balances[0].total, 12.5)
  assert.equal(auth, 'Bearer sk-test')
  const codeOf = async (f: typeof fetch) => { try { await getBalance('sk', f) } catch (e) { return (e as DeepSeekError).code } return 'none' }
  assert.equal(await codeOf(reply(401, {})), 'unauthorized')
  assert.equal(await codeOf(reply(429, {})), 'rate_limited')
  assert.equal(await codeOf(reply(503, {})), 'server')
  assert.equal(await codeOf((async () => { throw new TypeError('down') }) as typeof fetch), 'network')
})

test('burn is the drops between readings per day, ignoring top-ups', () => {
  const snaps = [
    { t: NOW - 2 * D, currency: 'USD', total: 20 },
    { t: NOW - 1 * D, currency: 'USD', total: 18 },   // spent 2
    { t: NOW - 12 * H, currency: 'USD', total: 40 },  // a top-up: ignored
    { t: NOW, currency: 'USD', total: 38 },           // spent 2
  ]
  assert.equal(burnPerDay(snaps, 'USD', NOW), 2) // 4 spent over 2 days
})

test('burn needs at least 12 hours of history and the same currency', () => {
  assert.equal(burnPerDay([{ t: NOW - 2 * H, currency: 'USD', total: 5 }, { t: NOW, currency: 'USD', total: 4 }], 'USD', NOW), null)
  assert.equal(burnPerDay([{ t: NOW - D, currency: 'CNY', total: 5 }, { t: NOW, currency: 'CNY', total: 4 }], 'USD', NOW), null)
})

test('snapshots keep two weeks, one reading per currency', () => {
  const old = [{ t: NOW - 20 * D, currency: 'USD', total: 1 }, { t: NOW - D, currency: 'USD', total: 2 }]
  const out = addSnapshots(old, { available: true, balances: [{ currency: 'USD', total: 3, granted: 0, toppedUp: 3 }, { currency: 'CNY', total: 9, granted: 0, toppedUp: 9 }] }, NOW)
  assert.deepEqual(out.map((s) => [s.currency, s.total]), [['USD', 2], ['USD', 3], ['CNY', 9]])
})

test('maskKey shows only the prefix and last four characters', () => {
  assert.equal(maskKey('sk-0123456789abcdef'), 'sk-…cdef')
  assert.equal(maskKey('short'), '••••')
})

test('spent today counts drops since midnight from the last reading before it, ignoring top-ups', () => {
  const midnight = Date.parse('2026-11-26T00:00:00Z')
  const snaps = [
    { t: midnight - 2 * H, currency: 'USD', total: 10 },
    { t: midnight + 1 * H, currency: 'USD', total: 9.5 },  // 0.5
    { t: midnight + 2 * H, currency: 'USD', total: 20 },   // top-up
    { t: midnight + 3 * H, currency: 'USD', total: 19.75 }, // 0.25
  ]
  assert.equal(spentSince(snaps, 'USD', midnight), 0.75)
  assert.equal(spentSince(snaps.slice(0, 1), 'USD', midnight), null) // no reading today yet
})


test('balanceHistory lists one currency oldest first and thins long runs, keeping both ends', () => {
  const snaps = Array.from({ length: 200 }, (_, i) => ({ t: NOW - (200 - i) * H, currency: 'USD', total: 100 - i * 0.1 }))
  snaps.push({ t: NOW, currency: 'CNY', total: 5 })
  const h = balanceHistory(snaps, 'USD')
  assert.equal(h.length, 48)
  assert.equal(h[0].total, 100)
  assert.equal(h[47].total, snaps[199].total)
  assert.ok(h.every((p, i) => i === 0 || p.t > h[i - 1].t))
  assert.deepEqual(balanceHistory([{ t: NOW, currency: 'USD', total: 3 }], 'USD'), [{ t: NOW, total: 3 }])
})

test('daily records count drops as spend and rises as top-ups, on the day of the new reading', () => {
  const t0 = Date.parse('2026-11-26T10:00:00Z')
  const snaps = [
    { t: t0, currency: 'USD', total: 20 },
    { t: t0 + 2 * H, currency: 'USD', total: 19 },
    { t: t0 + 4 * H, currency: 'USD', total: 18.5 },
    { t: t0 + 6 * H, currency: 'USD', total: 28.5 }, // a top-up of 10
    { t: t0 + 20 * H, currency: 'USD', total: 27.5 }, // next UTC day
  ]
  const days = daysFromSnapshots(snaps)
  assert.deepEqual(days.USD['2026-11-26'], { spent: 1.5, toppedUp: 10 })
  assert.deepEqual(days.USD['2026-11-27'], { spent: 1, toppedUp: 0 })
})

test('dsStats sums the week, the month and the top-ups, and projects the month at the recent rate', () => {
  const now = Date.parse('2026-11-26T12:00:00Z')
  const days = { USD: { '2026-11-01': { spent: 3, toppedUp: 20 }, '2026-11-22': { spent: 1, toppedUp: 0 }, '2026-11-26': { spent: 0.5, toppedUp: 0 } } }
  const s = dsStats(days, 'USD', now, 12, 1, 12)
  assert.equal(s.spent7d, 1.5)
  assert.equal(s.spentMonth, 4.5)
  assert.equal(s.toppedUp30d, 20)
  assert.equal(s.projectedMonth, 4.5 + 4) // four days left at 1 a day
  assert.equal(s.runsOutOn, '2026-12-08')
  assert.equal(s.trackedSince, '2026-11-01')
  // Every retained day, from the first record to today, so any period can be drawn from it.
  assert.equal(s.daily.length, 26)
  assert.deepEqual(s.daily[0], { date: '2026-11-01', spent: 3 })
  assert.deepEqual(s.daily.at(-1), { date: '2026-11-26', spent: 0.5 })
  // A short history still gets the last 14 days, zero-filled.
  assert.equal(dsStats({ USD: { '2026-11-25': { spent: 1, toppedUp: 0 } } }, 'USD', now, 12, 1, 12).daily.length, 14)
})

test('dsStats adds up 30 days and everything on record', () => {
  const now = Date.parse('2026-11-26T12:00:00Z')
  const days = { USD: { '2026-09-01': { spent: 10, toppedUp: 0 }, '2026-10-28': { spent: 2, toppedUp: 0 }, '2026-10-27': { spent: 4, toppedUp: 0 }, '2026-11-26': { spent: 0.5, toppedUp: 0 } } }
  const s = dsStats(days, 'USD', now, 12, 1, 12)
  assert.equal(s.spent30d, 2.5) // 28 Oct is 29 days back: in; 27 Oct is 30 back: out
  assert.equal(s.spentAll, 16.5)
})

test('dsStats says nothing it cannot know', () => {
  const s = dsStats({}, 'USD', Date.parse('2026-11-26T12:00:00Z'), 5, null, null)
  assert.equal(s.spent7d, null)
  assert.equal(s.spentMonth, null)
  assert.equal(s.spent30d, null)
  assert.equal(s.spentAll, null)
  assert.equal(s.projectedMonth, null)
  assert.equal(s.runsOutOn, null)
  assert.equal(s.trackedSince, null)
  assert.ok(s.daily.every((d) => d.spent === 0))
})

test('dsStats ignores future records in every total', () => {
  const days = { USD: { '2026-11-25': { spent: 2, toppedUp: 1 }, '2026-11-27': { spent: 50, toppedUp: 20 } } }
  const s = dsStats(days, 'USD', Date.parse('2026-11-26T12:00:00Z'), 10, 1, 10)
  assert.equal(s.spentAll, 2)
  assert.equal(s.spentMonth, 2)
  assert.equal(s.spent30d, 2)
  assert.equal(s.toppedUp30d, 1)
  assert.equal(s.trackedSince, '2026-11-25')
})

import { assert, test } from 'orca/testing'
// @ts-ignore node typings are not shipped with Orca's test kit
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { tmpdir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's test kit
import { join } from 'node:path'
import { addToDays, burnPerDay, daysFromSnapshots, type DeepSeekAccount, type DeepSeekSnapshot, type DsDays } from '../core/deepseek'
import { serializedBytes, readAccountState, writeAccountState, OPENROUTER_STATE_FILE, DEEPSEEK_STATE_FILE } from './account-state'

declare const process: { platform: string }

const MIN = 60_000
const DAY = 24 * 60 * MIN
const NOW = Date.parse('2026-12-13T12:00:00Z')
const MAX_VALUE = 262_144
const MAX_PLUGIN = 5_242_880

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'fishbone-account-state-'))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

test('one and five minute readings retain exact spend, burn, top-ups and latest balances for multiple currencies', () => {
  for (const interval of [MIN, 5 * MIN]) {
    let snapshots: DeepSeekSnapshot[] = []
    let days: DsDays = {}
    const previous: Record<string, DeepSeekSnapshot> = {}
    const balances: Record<string, number> = { USD: 100, CNY: 500 }
    const reference: Record<string, { spent: number; toppedUp: number; latest: number }> = {
      USD: { spent: 0, toppedUp: 0, latest: 100 }, CNY: { spent: 0, toppedUp: 0, latest: 500 },
    }
    for (let t = NOW - 14 * DAY; t <= NOW; t += interval) {
      if (t > NOW - 14 * DAY) {
        const i = Math.round((t - (NOW - 14 * DAY)) / interval)
        for (const [currency, rate] of [['USD', 0.002], ['CNY', 0.01]] as const) {
          const delta = i === Math.floor((7 * DAY) / interval) ? 10 : -rate
          balances[currency] += delta
          reference[currency].spent += Math.max(0, -delta)
          reference[currency].toppedUp += Math.max(0, delta)
        }
      }
      const account: DeepSeekAccount = { available: true, balances: Object.entries(balances).map(([currency, total]) => ({ currency, total, granted: 0, toppedUp: 0 })) }
      for (const balance of account.balances) {
        const current: DeepSeekSnapshot = { t, currency: balance.currency, total: balance.total }
        const prev = previous[current.currency]
        days = addToDays(days, prev, current)
        reference[current.currency].latest = current.total
        previous[current.currency] = current
        snapshots.push(current)
      }
    }
    const rebuilt = daysFromSnapshots(snapshots)
    assert.deepEqual(rebuilt, days, `${interval / MIN}-minute daily records match the incremental reference`)
    assert.equal(reference.USD.latest, balances.USD)
    assert.equal(reference.CNY.latest, balances.CNY)
    for (const currency of ['USD', 'CNY']) {
      const records = Object.values(rebuilt[currency])
      const measured = records.reduce((sum, d) => sum + d.spent, 0)
      assert.ok(Math.abs(measured - reference[currency].spent) < 0.01)
      const recent = snapshots.filter((s) => s.currency === currency && s.t >= NOW - 7 * DAY)
      const referenceBurn = recent.slice(1).reduce((sum, s, i) => sum + Math.max(0, recent[i].total - s.total), 0) / ((recent.at(-1)!.t - recent[0].t) / DAY)
      assert.ok(Math.abs(burnPerDay(snapshots, currency, NOW)! - referenceBurn) < 1e-8)
    }
  }
})

test('synthetic host-value quota measurement moves OpenRouter and DeepSeek histories into bounded files', async () => {
  await withTempDir(async (dir) => {
    const now = NOW
    const ds = Array.from({ length: 20_161 }, (_, i) => ({ t: now - 14 * DAY + i * MIN, currency: 'USD', total: 100 - i / 10_000 }))
    const openRows = Array.from({ length: 12_000 }, (_, i) => ({ date: '2026-12-12', model: `synthetic-model-${i % 50}`, endpoint: 'synthetic', usage: i / 100, byokUsage: 0, requests: 1, prompt: 100, completion: 20, reasoning: 0, cached: 0 }))
    const perKey = Object.fromEntries(Array.from({ length: 80 }, (_, k) => [`key-${k}`, openRows.slice(k * 150, (k + 1) * 150)]))
    const openState = { cache: { credits: { totalCredits: 100, totalUsage: 10 }, keys: Array.from({ length: 120 }, (_, i) => ({ hash: `key-${i}`, name: `Synthetic ${i}` })) }, rows: openRows, snapshots: [], keyRows: perKey, keyFetch: {}, keyAgents: {} }
    const oldHostValues = { cache: openState.cache, rows: openRows, keyRows: perKey, dsSnapshots: ds }
    const oldSizes = Object.values(oldHostValues).map(serializedBytes)
    assert.ok(Math.max(...oldSizes) > MAX_VALUE, 'the uncompressed per-key map exceeds the 256 KiB per-value cap')
    assert.ok(oldSizes.reduce((a, b) => a + b, 0) < MAX_PLUGIN, 'synthetic host usage fits plugin quota before metadata but its largest value exceeds the value cap')
    const retainedHostMetadata = {
      meta: { lastRefreshAt: now, lastError: null, errorSince: null, authFailed: false },
      alerts: { lowFired: false, budgetFiredDate: null, monthlyFiredMonth: null, dsLowFired: false },
      keyLabel: 'sk-or-v1-abc...xyz', dsLabel: 'sk-…cdef',
    }
    const afterSizes = Object.values(retainedHostMetadata).map(serializedBytes)
    assert.ok(Math.max(...afterSizes) < MAX_VALUE)
    assert.ok(MAX_PLUGIN - afterSizes.reduce((a, b) => a + b, 0) > MAX_PLUGIN - 1024, 'account history leaves the host store, retaining nearly the full plugin quota for metadata and unrelated values')
    await writeAccountState(dir, OPENROUTER_STATE_FILE, openState)
    await writeAccountState(dir, DEEPSEEK_STATE_FILE, { cache: { available: true, balances: [{ currency: 'USD', total: 1, granted: 0, toppedUp: 0 }], at: now }, snapshots: ds, days: {}, meta: { error: null, authFailed: false } })
    const migrated = await readAccountState<typeof openState>(dir, OPENROUTER_STATE_FILE)
    assert.equal(migrated?.keyRows['key-79'].length, 150)
    const fileBytes = new TextEncoder().encode(readFileSync(join(dir, OPENROUTER_STATE_FILE), 'utf8')).byteLength
    const dsBytes = new TextEncoder().encode(readFileSync(join(dir, DEEPSEEK_STATE_FILE), 'utf8')).byteLength
    assert.ok(fileBytes > MAX_VALUE && dsBytes > MAX_VALUE, 'history is retained whole on disk while outside each host value')
    assert.ok(fileBytes + dsBytes < MAX_PLUGIN, 'bounded histories remain below the plugin cap even if stored together')
    assert.equal(oldSizes.length, 4)
  })
})

test('failed replacement leaves the last good account document readable and retry can replace it', async () => {
  await withTempDir(async (dir) => {
    const good = { reading: 1 }
    await writeAccountState(dir, OPENROUTER_STATE_FILE, good)
    const blocked = join(dir, 'blocked')
    writeFileSync(blocked, 'file')
    await assert.rejects(() => writeAccountState(blocked, OPENROUTER_STATE_FILE, { reading: 2 }))
    assert.deepEqual(await readAccountState(dir, OPENROUTER_STATE_FILE), good)
    await writeAccountState(dir, OPENROUTER_STATE_FILE, { reading: 2 })
    assert.deepEqual(await readAccountState(dir, OPENROUTER_STATE_FILE), { reading: 2 })
  })
})

test('new and replacement account files are owner-only, and new directories are private on POSIX', async () => {
  if (process.platform === 'win32') return
  await withTempDir(async (base) => {
    const parent = join(base, 'user-selected')
    const dir = join(parent, 'new-account-dir')
    await writeAccountState(dir, OPENROUTER_STATE_FILE, { reading: 1 })
    assert.equal(statSync(dir).mode & 0o777, 0o700, 'the newly created app directory is owner-only')
    const file = join(dir, OPENROUTER_STATE_FILE)
    assert.equal(statSync(file).mode & 0o777, 0o600, 'the new account file is owner-only')

    chmodSync(file, 0o644)
    await writeAccountState(dir, OPENROUTER_STATE_FILE, { reading: 2 })
    assert.equal(statSync(file).mode & 0o777, 0o600, 'atomic replacement restores the owner-only mode')

    await writeAccountState(dir, OPENROUTER_STATE_FILE, { reading: 2 })
    assert.equal(statSync(file).mode & 0o777, 0o600, 'a second atomic replacement stays owner-only')

    chmodSync(parent, 0o750)
    await writeAccountState(parent, OPENROUTER_STATE_FILE, { reading: 3 })
    assert.equal(statSync(parent).mode & 0o777, 0o750, 'an existing user-selected directory keeps its mode')
  })
})

test('unreadable account state is not treated as an empty account', async () => {
  await withTempDir(async (dir) => {
    writeFileSync(join(dir, OPENROUTER_STATE_FILE), '{broken')
    await assert.rejects(() => readAccountState(dir, OPENROUTER_STATE_FILE))
    assert.equal(readFileSync(join(dir, OPENROUTER_STATE_FILE), 'utf8'), '{broken')
    writeFileSync(join(dir, OPENROUTER_STATE_FILE), 'null')
    await assert.rejects(() => readAccountState(dir, OPENROUTER_STATE_FILE))
  })
})

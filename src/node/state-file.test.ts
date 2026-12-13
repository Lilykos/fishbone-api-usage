// The agent state's cache file: where its directory resolves on each platform, and that a whole
// state written there comes back whole (or salvages a torn one), with no temporary file left behind.
import { assert, test } from 'orca/testing'
// @ts-ignore node typings are not shipped with Orca's test kit
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { tmpdir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's test kit
import { join } from 'node:path'
import { emptyState, packState, pathKey, type AgentState } from '../core/agents'
import { STATE_FILE_NAME, deleteStateFile, readStateFile, resolveStateDir, writeStateFile } from './state-file'

declare const process: { env: Record<string, string | undefined>; platform: string }

const NOW = Date.parse('2026-12-05T12:00:00Z')

const fixtureState = (): AgentState => {
  const st = emptyState()
  st.days.claude['2026-12-05'] = { 'claude-sonnet-5-5': { input: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 500, n: 1, c: 0.5 } }
  st.days.opencode['2026-12-05'] = { 'kimi-k3': { input: 2000, cacheRead: 500, cacheWrite5m: 0, cacheWrite1h: 0, output: 100, n: 1, c: 0.4, v: 0.4 } }
  st.recent = [[Math.floor(NOW / 60_000), 0.5, 1500]]
  st.seen = [111, 222]
  st.seenEpochs = { claude: 1 }
  st.opencodeMessages = {}
  for (let i = 0; i < 10; i++) {
    st.opencodeMessages[`msg-${i}`] = { date: '2026-12-05', model: 'kimi-k3', tokens: { input: 1000 + i, cacheRead: 10, cacheWrite5m: 0, cacheWrite1h: 0, output: 120 }, cost: 0.4, via: true, updated: 1000 + i, finished: true }
  }
  st.opencodeRemainder = { '2026-12-05': { 'kimi-k3': { input: 1000, cacheRead: 500, cacheWrite5m: 0, cacheWrite1h: 0, output: 120, n: 1, c: 0.6 } } }
  st.opencodeDebitedIds = ['msg-0']
  st.files = { [pathKey('/some/session.jsonl')]: { k: 'claude', o: 999, present: true } }
  st.scannedAt = NOW
  return st
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'fishbone-statefile-'))
  try {
    return await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the state directory follows the platform cache root under a fishbone-api-usage folder', () => {
  assert.equal(
    resolveStateDir({ platform: 'darwin', env: { HOME: '/Users/x' }, home: '/fallback' }),
    '/Users/x/Library/Caches/fishbone-api-usage',
    'macOS: ~/Library/Caches',
  )
  assert.equal(
    resolveStateDir({ platform: 'darwin', env: {}, home: '/fallback' }),
    '/fallback/Library/Caches/fishbone-api-usage',
    'macOS without $HOME: the home fallback',
  )
  assert.equal(
    resolveStateDir({ platform: 'linux', env: { HOME: '/home/x', XDG_CACHE_HOME: '/xdg' }, home: '/fallback' }),
    '/xdg/fishbone-api-usage',
    'Linux: $XDG_CACHE_HOME wins over ~/.cache',
  )
  assert.equal(
    resolveStateDir({ platform: 'linux', env: { HOME: '/home/x' }, home: '/fallback' }),
    '/home/x/.cache/fishbone-api-usage',
    'Linux without XDG: ~/.cache',
  )
  assert.equal(
    resolveStateDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', USERPROFILE: 'C:\\Users\\x' }, home: 'C:\\fallback' }),
    'C:\\Users\\x\\AppData\\Local\\fishbone-api-usage',
    'Windows: %LOCALAPPDATA%',
  )
  assert.equal(
    resolveStateDir({ platform: 'win32', env: { USERPROFILE: 'C:\\Users\\x' }, home: 'C:\\fallback', tmpdir: 'C:\\Temp' }),
    'C:\\Temp\\fishbone-api-usage',
    'Windows without LOCALAPPDATA: the temp fallback, as in Usage Insights',
  )
})

test('FISHBONE_STATE_DIR is the state directory itself and wins on every platform', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    assert.equal(
      resolveStateDir({
        platform,
        env: { FISHBONE_STATE_DIR: '/tmp/state', HOME: '/home/x', XDG_CACHE_HOME: '/xdg', LOCALAPPDATA: 'C:\\Local' },
        home: '/fallback',
      }),
      '/tmp/state',
      `${platform}: the override is used verbatim, with no subfolder appended`,
    )
  }
  assert.equal(
    resolveStateDir({ platform: 'linux', env: { FISHBONE_STATE_DIR: '   ', HOME: '/home/x' }, home: '/fallback' }),
    '/home/x/.cache/fishbone-api-usage',
    'a blank override is ignored',
  )
  // And with no arguments at all, the live environment is read at call time.
  const saved = process.env.FISHBONE_STATE_DIR
  process.env.FISHBONE_STATE_DIR = '/tmp/live-state'
  try {
    assert.equal(resolveStateDir(), '/tmp/live-state')
  } finally {
    if (saved === undefined) delete process.env.FISHBONE_STATE_DIR
    else process.env.FISHBONE_STATE_DIR = saved
  }
})

test('a written state comes back whole, and no temporary file is left behind', async () => {
  await withTempDir(async (dir) => {
    const st = fixtureState()
    await writeStateFile(dir, st)
    assert.deepEqual(await readStateFile(dir), st, 'the state round-trips through the file, opencodeMessages included')
    assert.deepEqual(readdirSync(dir), [STATE_FILE_NAME], 'the tmp file was renamed over the state file')

    const next = fixtureState()
    next.seen = [999]
    await writeStateFile(dir, next)
    assert.deepEqual(await readStateFile(dir), next, 'a second write replaces the first')
    assert.deepEqual(readdirSync(dir), [STATE_FILE_NAME], 'still no temporary file after the rewrite')
  })
})

test('writing creates the state directory when it does not exist yet', async () => {
  await withTempDir(async (base) => {
    const dir = join(base, 'a', 'b', 'c')
    const st = fixtureState()
    await writeStateFile(dir, st)
    assert.deepEqual(await readStateFile(dir), st)
  })
})

test('new and replacement state files are owner-only, and new directories are private on POSIX', async () => {
  if (process.platform === 'win32') return
  await withTempDir(async (base) => {
    const parent = join(base, 'user-selected')
    const dir = join(parent, 'new-state-dir')
    await writeStateFile(dir, fixtureState())
    assert.equal(statSync(dir).mode & 0o777, 0o700, 'the newly created app directory is owner-only')
    const file = join(dir, STATE_FILE_NAME)
    assert.equal(statSync(file).mode & 0o777, 0o600, 'the new state file is owner-only')

    chmodSync(file, 0o644)
    await writeStateFile(dir, fixtureState())
    assert.equal(statSync(file).mode & 0o777, 0o600, 'atomic replacement restores the owner-only mode')

    await writeStateFile(dir, fixtureState())
    assert.equal(statSync(file).mode & 0o777, 0o600, 'a second atomic replacement stays owner-only')

    chmodSync(parent, 0o750)
    await writeStateFile(parent, fixtureState())
    assert.equal(statSync(parent).mode & 0o777, 0o750, 'an existing user-selected directory keeps its mode')
  })
})

test('a missing or unusable state file reads as no state', async () => {
  await withTempDir(async (dir) => {
    assert.equal(await readStateFile(dir), null, 'no file yet')
    assert.equal(await readStateFile(join(dir, 'never-made')), null, 'no directory at all')
    writeFileSync(join(dir, STATE_FILE_NAME), 'not json {{{', 'utf8')
    assert.equal(await readStateFile(dir), null, 'malformed content salvage rejects')
    writeFileSync(join(dir, STATE_FILE_NAME), '{"v":2}', 'utf8')
    assert.equal(await readStateFile(dir), null, 'a parseable non-state is rejected')
  })
})

test('a state file cut short by a killed write salvages like a truncated pack did', async () => {
  await withTempDir(async (dir) => {
    const st = fixtureState()
    const packed = packState(st).join('')
    // Cut inside the msg-6 entry: complete days and the entries before the cut survive, the rest is absent.
    const at = packed.indexOf('"msg-6"')
    assert.ok(at > 0)
    writeFileSync(join(dir, STATE_FILE_NAME), packed.slice(0, at + 12), 'utf8')
    const salvaged = await readStateFile(dir)
    assert.ok(salvaged)
    assert.deepEqual(salvaged!.days, st.days, 'complete days survive')
    assert.deepEqual(salvaged!.seen, st.seen, 'complete seen survives')
    assert.deepEqual(
      Object.keys(salvaged!.opencodeMessages ?? {}),
      ['msg-0', 'msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5'],
      'exactly the entries completed before the cut survive',
    )
    assert.equal(salvaged!.opencodeRemainder, undefined, 'a field past the cut is absent, as in a pre-retention state')
  })
})

test('concurrent writes each save their own state whole, with no tmp files left behind', async () => {
  await withTempDir(async (dir) => {
    const states = Array.from({ length: 50 }, (_, i) => {
      const st = fixtureState()
      st.seen = [1000 + i]
      return st
    })
    let rejected = 0
    let firstError = ''
    await Promise.all(
      states.map((st) =>
        writeStateFile(dir, st).catch((e: unknown) => {
          rejected++
          if (!firstError) firstError = e instanceof Error ? `${e.message} (${(e as { code?: string }).code ?? 'no code'})` : String(e)
        }),
      ),
    )
    assert.equal(rejected, 0, `every overlapping write resolves; ${rejected} rejected, first: ${firstError}`)
    const final = await readStateFile(dir)
    assert.ok(final, 'the final file parses as a whole state')
    assert.ok(
      states.some((st) => JSON.stringify(st) === JSON.stringify(final)),
      'the final file is exactly one of the written states',
    )
    assert.deepEqual(readdirSync(dir), [STATE_FILE_NAME], 'no .tmp leftovers after the overlapping writes')
  })
})

test('deleting the state file removes it and ignores its absence', async () => {
  await withTempDir(async (dir) => {
    await writeStateFile(dir, fixtureState())
    await deleteStateFile(dir)
    assert.equal(await readStateFile(dir), null, 'the file is gone')
    await deleteStateFile(dir) // no throw when there is nothing to delete
    await deleteStateFile(join(dir, 'never-made'))
  })
})

// Regression tests for the OpenCode cursor/updated-message and Codex copied/resumed transcript cases. They use
// temporary fixtures only; no user transcript or database is read. The scanner now rebuilds an OpenCode day
// from the database and keys Codex turns by session/turn metadata, so these tests are expected to pass.
//
// 1. OpenCode: the latest `time_updated` row is also the cursor row, and the query uses `>=`. Replaying it must
//    not count it again, and a changed row must replace its old contribution rather than add to it.
// 2. Codex: a copied transcript, or a resumed session that replays the same turn, must count once; independent
//    subagents that share a root turn id but have different turn ids must still count separately.
// 3. Claude: a long first scan must not track pre-window minutes in `state.recent` (its lookup is linear), while
//    day/model totals for old events must be preserved.
import { assert, test } from 'orca/testing'
// @ts-ignore node typings are not shipped with Orca's test kit
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { join } from 'node:path'
import { agentRoots, scanAgents } from './agent-scan'
import { RECENT_WINDOW_MS, Seen, addEvent, agentView, claudeWindow, compactOpencodeMessages, emptyState, forgetAgent, hash32, packState, pathKey, unpackState, type AgentKind, type AgentState, type UsageEvent } from '../core/agents'
import { DAY, NOW, claudeLine, codexTurn, makeAntigravityDb, makeOpenCodeDb, openSqlite, piLine, withHome, type HomePaths, type HomeScope } from '../../tests/helpers'

type Roots = ReturnType<typeof agentRoots>

/**
 * One finished OpenCode v2 assistant message whose `time_updated` is also the database cursor. Its `date` is
 * 2026-12-05; cost is what OpenCode wrote down, so no price table is involved.
 */
const opencodeWithOneMessage = (dir: string) => makeOpenCodeDb(dir, [{ id: 'a', at: '2026-12-05T08:00:00Z', cost: 0.4 }])

/** Two finished messages on different UTC days, for the one-time migration test. */
const opencodeWithTwoDays = (dir: string) => makeOpenCodeDb(dir, [
  { id: 'a', at: '2026-12-04T08:00:00Z', cost: 0.4 },
  { id: 'b', at: '2026-12-05T08:00:00Z', cost: 0.6 },
])

test('an unchanged OpenCode cursor row is not counted again after the 72-hour Seen horizon', async () => {
  await withHome(async (h) => {
    const made = await opencodeWithOneMessage(h.paths.opencode)
    if (!made) return
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.4)

    // A worker restart persists the cursor and seen data; the fix must survive the round trip.
    const restored = unpackState(packState(st))
    assert.ok(restored)
    const state = restored!

    // The database did not change. Four days later any 72-hour dedupe horizon has long passed; an unchanged
    // cursor row must still not be folded into the aggregate again.
    const later = NOW + 4 * DAY
    await scanAgents(state, { now: later, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(state, 'opencode', later).all.cost, 0.4, 'the horizon scan itself must not add the row')

    // This is the scan that used to replay the row once Seen dropped its hash. The day rebuild makes replay
    // idempotent, so it must stay at 0.4 on this and every later scan.
    await scanAgents(state, { now: later + 1000, roots: h.roots, kinds: ['opencode'] })
    assert.equal(
      agentView(state, 'opencode', later + 1000).all.cost,
      0.4,
      'an unchanged cursor row must not be added again after the dedupe horizon',
    )

    await scanAgents(state, { now: later + 2000, roots: h.roots, kinds: ['opencode'] })
    assert.equal(
      agentView(state, 'opencode', later + 2000).all.cost,
      0.4,
      'repeated scans of an unchanged database must not keep increasing OpenCode spend',
    )

    assert.ok(!JSON.stringify(state).includes('SECRET TEXT'))
  })
})

test('a changed OpenCode message replaces its previous contribution, it does not add a second one', async () => {
  await withHome(async (h) => {
    const db = await opencodeWithOneMessage(h.paths.opencode)
    if (!db) return
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.4)
    db.close()

    // OpenCode recalculates the same message's cost and tokens; its time_updated moves forward.
    const db2 = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!db2) return
    db2.prepare("UPDATE session_message SET time_updated = ?, data = json_set(data, '$.cost', 0.7, '$.tokens.input', 2000) WHERE id = 'a'").run(
      Date.parse('2026-12-05T08:00:02Z'),
    )
    db2.close()

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    const v = agentView(st, 'opencode', NOW)
    // The row's new value is $0.70 and 2000 input tokens, not $1.10 and 3000 input tokens.
    assert.equal(v.all.cost, 0.7)
    assert.equal(v.all.tokens, 2000 + 100 + 20 + 500)
  })
})

test('an old inflated OpenCode state is repaired once without erasing days the database still has', async () => {
  await withHome(async (h) => {
    const made = await opencodeWithTwoDays(h.paths.opencode)
    if (!made) return
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1)

    // What a pre-fix state could look like: the older day was replayed before the cursor moved on. The latest
    // day is still the cursor, so without a migration only that day would be rebuilt.
    const older = st.days.opencode['2026-12-04']['kimi-k3']
    older.input *= 2
    older.n *= 2
    older.c = 0.8
    delete st.opencodeMigrated

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1, 'the one-time rebuild must remove the replay inflation')
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.4)
    assert.equal(st.opencodeMigrated, 1)
  })
})

test('a day the database no longer returns is preserved by the one-time rebuild', async () => {
  await withHome(async (h) => {
    const db = await opencodeWithTwoDays(h.paths.opencode)
    if (!db) return
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1)
    db.close()

    // Simulate a source that no longer has the older row. The rebuild must not silently erase an accumulated day.
    const db2 = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!db2) return
    db2.prepare("DELETE FROM session_message WHERE id = 'a'").run()
    db2.close()

    delete st.opencodeMigrated
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1, 'a day with no source rows must be kept')
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.4)
  })
})

/** Moves a database file and any `-wal`/`-shm` sidecars beside it to `to` (plus the same suffix). */
function moveDbFile(from: string, to: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(from + suffix)) renameSync(from + suffix, to + suffix)
  }
}

/**
 * A second OpenCode database in the same folder as `opencode.db`, holding one finished message. The builder
 * always creates a file named `opencode.db`, so the second database is built in a scratch subfolder and its
 * file renamed to `opencode-nightly.db` (still matching the scanner's `opencode*.db` pattern).
 * Returns the nightly database path, or null when SQLite is unavailable.
 */
async function makeNightlyDb(opencodeDir: string, id: string, at: string, cost: number): Promise<string | null> {
  const scratch = join(opencodeDir, 'nightly-tmp')
  mkdirSync(scratch, { recursive: true })
  const db = await makeOpenCodeDb(scratch, [{ id, at, cost }])
  if (!db) return null
  db.close()
  const nightly = join(opencodeDir, 'opencode-nightly.db')
  moveDbFile(join(scratch, 'opencode.db'), nightly)
  return nightly
}

/**
 * A second OpenCode database holding the given rows: same-id copies of a message with different creation or
 * update times, for the stale-copy probes. Returns the nightly database path, or null when SQLite is unavailable.
 */
async function makeNightlyDbRows(opencodeDir: string, rows: Parameters<typeof makeOpenCodeDb>[1]): Promise<string | null> {
  const scratch = join(opencodeDir, 'nightly-rows-tmp')
  mkdirSync(scratch, { recursive: true })
  const db = await makeOpenCodeDb(scratch, rows)
  if (!db) return null
  db.close()
  const nightly = join(opencodeDir, 'opencode-nightly.db')
  moveDbFile(join(scratch, 'opencode.db'), nightly)
  return nightly
}

/**
 * A third OpenCode database (`opencode-third.db`, matching the scanner's pattern) holding the given rows,
 * for a newer copy that only appears at upgrade alongside the stable loser. Returns its path, or null when
 * SQLite is unavailable.
 */
async function makeThirdDbRows(opencodeDir: string, rows: Parameters<typeof makeOpenCodeDb>[1]): Promise<string | null> {
  const scratch = join(opencodeDir, 'third-rows-tmp')
  mkdirSync(scratch, { recursive: true })
  const db = await makeOpenCodeDb(scratch, rows)
  if (!db) return null
  db.close()
  const third = join(opencodeDir, 'opencode-third.db')
  moveDbFile(join(scratch, 'opencode.db'), third)
  return third
}

/**
 * A fourth OpenCode database (`opencode-fourth.db`) holding the given rows, so a fixture can show three
 * present copies of one message id at upgrade (stable, third and the winner's database) while a fourth
 * database carrying an unrelated row of the saved aggregate is away. Returns its path, or null when
 * SQLite is unavailable.
 */
async function makeFourthDbRows(opencodeDir: string, rows: Parameters<typeof makeOpenCodeDb>[1]): Promise<string | null> {
  const scratch = join(opencodeDir, 'fourth-rows-tmp')
  mkdirSync(scratch, { recursive: true })
  const db = await makeOpenCodeDb(scratch, rows)
  if (!db) return null
  db.close()
  const fourth = join(opencodeDir, 'opencode-fourth.db')
  moveDbFile(join(scratch, 'opencode.db'), fourth)
  return fourth
}

/**
 * An OpenCode database under an exact file name in the folder, holding the given rows. The rounding-drift
 * fixtures name their databases `opencode-aaa.db` / `opencode-zzz.db` so the sorted scan order can be
 * swapped between the public-era scan and the upgrade scan simply by renaming the files.
 */
async function makeNamedDbRows(opencodeDir: string, filename: string, rows: Parameters<typeof makeOpenCodeDb>[1]): Promise<string | null> {
  const scratch = join(opencodeDir, filename + '-build-tmp')
  mkdirSync(scratch, { recursive: true })
  const db = await makeOpenCodeDb(scratch, rows)
  if (!db) return null
  db.close()
  const target = join(opencodeDir, filename)
  moveDbFile(join(scratch, 'opencode.db'), target)
  return target
}

/** Swaps the contents of two named database files in the folder (via a temporary name). */
function swapDbFiles(opencodeDir: string, a: string, b: string): void {
  const pa = join(opencodeDir, a)
  const pb = join(opencodeDir, b)
  const tmp = join(opencodeDir, 'opencode-swap-tmp.db')
  moveDbFile(pa, tmp)
  moveDbFile(pb, pa)
  moveDbFile(tmp, pb)
}

test('OpenCode spend from a database that disappears is retained, and its return does not double count', async () => {
  await withHome(async (h) => {
    const stable = await makeOpenCodeDb(h.paths.opencode, [{ id: 'a-stable', at: '2026-12-05T08:00:00Z', cost: 0.4 }])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDb(h.paths.opencode, 'b-nightly', '2026-12-05T09:00:00Z', 0.6)
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    // The nightly database vanishes (renamed away, sidecars and all): its $0.60 must stay recorded.
    moveDbFile(nightly, nightly + '.away')
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1, 'a missing database must not erase its recorded spend')
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1, 'the retained spend must survive repeat rescans')

    // The database returns with the same message: upserting it must not count it a second time.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1, 'a returning database must not double count')
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)
  })
})

test('OpenCode spend from a deleted row in a surviving database is retained', async () => {
  await withHome(async (h) => {
    const db = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'a', at: '2026-12-05T08:00:00Z', cost: 0.4 },
      { id: 'b', at: '2026-12-05T09:00:00Z', cost: 0.6 },
    ])
    if (!db) return
    db.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    const db2 = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!db2) return
    db2.prepare("DELETE FROM session_message WHERE id = 'a'").run()
    db2.close()

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1, 'a deleted row must not erase its recorded spend')
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1, 'the retained spend must survive repeat rescans')
  })
})

/**
 * The state as the version before per-message retention saved it: the same day aggregates and cursors, but
 * no retention fields. Built by round-tripping through pack/unpack so the shape is exactly what an older
 * persisted state unpacks to.
 */
function preRetentionState(st: AgentState): AgentState {
  const old = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
  delete old.opencodeMessages
  delete old.opencodeRemainder
  delete old.opencodeSeedCursors
  const back = unpackState([JSON.stringify(old)])
  assert.ok(back)
  return back!
}

/**
 * The state as the public `agents` branch (5832237) saved it: the same day aggregates and cursors, but no
 * retention fields and the replay-repair flag never set, since that version knew neither. Round-tripped through
 * pack/unpack shape so the scan sees exactly the fields such a state unpacks to.
 */
function publicBranchState(st: AgentState): AgentState {
  const old = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
  delete old.opencodeMessages
  delete old.opencodeRemainder
  delete old.opencodeMigrated
  delete old.opencodeSeedCursors
  const back = unpackState([JSON.stringify(old)])
  assert.ok(back)
  return back!
}

test('a pre-retention OpenCode state keeps its totals when the databases are intact, and seeds retention', async () => {
  await withHome(async (h) => {
    const db = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'a', at: '2026-12-05T08:00:00Z', cost: 0.4 },
      { id: 'b', at: '2026-12-05T09:00:00Z', cost: 0.6 },
    ])
    if (!db) return
    db.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1)

    // First scan under the retention code, from a state saved without it: totals must not move.
    const migrated = preRetentionState(st)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1, 'migration with intact databases must keep the retained totals')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    // The intact migration seeded per-message retention: deleting a row afterwards still cannot erase it.
    const db2 = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!db2) return
    db2.prepare("DELETE FROM session_message WHERE id = 'a'").run()
    db2.close()
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1, 'retention seeded at migration must retain later deletions')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)
  })
})

test('a pre-retention OpenCode state never drops below its saved aggregate when a database is already absent at migration', async () => {
  await withHome(async (h) => {
    const stable = await makeOpenCodeDb(h.paths.opencode, [{ id: 'a-stable', at: '2026-12-05T08:00:00Z', cost: 0.4 }])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDb(h.paths.opencode, 'b-nightly', '2026-12-05T09:00:00Z', 0.6)
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1)

    // Upgrade time: the nightly database is already gone, and the saved state has no retention. The day
    // aggregate must not shrink below $1.00 -- the absent portion is carried as a per-day remainder.
    moveDbFile(nightly, nightly + '.away')
    const migrated = preRetentionState(st)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1, 'the pre-upgrade aggregate is the floor when rows are absent')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1, 'the remainder must survive repeat rescans')

    // The database returns: its message is seen for the first time as a retained id, so it consumes the
    // remainder portion it represents instead of being added on top of it.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1, 'a message returning after migration must consume its remainder, not double count')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)
  })
})

test('OpenCode retention survives a pack/unpack round trip, and an old state unpacks without it', () => {
  const st = emptyState()
  st.opencodeMessages = { a: { date: '2026-12-05', model: 'kimi-k3', tokens: { input: 1000, cacheRead: 500, cacheWrite5m: 0, cacheWrite1h: 0, output: 120 }, cost: 0.4, via: true } }
  st.opencodeRemainder = { '2026-12-05': { 'kimi-k3': { input: 1000, cacheRead: 500, cacheWrite5m: 0, cacheWrite1h: 0, output: 120, n: 1, c: 0.6 } } }
  const back = unpackState(packState(st))
  assert.ok(back)
  assert.deepEqual(back!.opencodeMessages, st.opencodeMessages)
  assert.deepEqual(back!.opencodeRemainder, st.opencodeRemainder)

  const old = preRetentionState(st)
  assert.equal(old.opencodeMessages, undefined)
  assert.equal(old.opencodeRemainder, undefined)
})

test('round 7: a round-6 bare DB-key snapshot unpacks to cursors from its files, and malformed cursor entries drop', () => {
  // States saved by the round-6 code carry `opencodeSeedDbs`, a bare key list. Unpack derives each listed
  // database's cursor from the `files` entry saved beside it and drops the legacy field, so such a dev-only
  // state neither crashes nor loses eligibility wholesale; a listed key with no file entry gets no cursor.
  const st = emptyState()
  const key = pathKey('/some/opencode.db')
  st.files[key] = { k: 'opencode', o: 12345 }
  const legacy = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
  legacy.opencodeSeedDbs = [key, 'missing-key']
  const back = unpackState([JSON.stringify(legacy)])
  assert.ok(back)
  assert.deepEqual(back!.opencodeSeedCursors, { [key]: 12345 }, 'the cursor is derived from the same-state files entry')
  assert.equal((back! as AgentState & { opencodeSeedDbs?: unknown }).opencodeSeedDbs, undefined, 'the legacy key list is dropped after migration')

  // A malformed cursor entry is dropped on its own: that database has no eligible loser copies, the rest keep theirs.
  const malformed = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
  malformed.opencodeSeedCursors = { [key]: 12345, other: 'not-a-number', negative: -1 }
  const cleaned = unpackState([JSON.stringify(malformed)])
  assert.ok(cleaned)
  assert.deepEqual(cleaned!.opencodeSeedCursors, { [key]: 12345 }, 'only the valid cursor entry survives unpack')
})

test('a stale older copy of an OpenCode message does not overwrite the newer retained version', async () => {
  await withHome(async (h) => {
    // The same message id and creation time in two databases: stable is the older copy ($0.40), nightly the
    // newer one ($0.60, later time_updated). The newer copy must win and keep winning.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T08:00:01Z', cost: 0.4 },
    ])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T08:00:10Z', cost: 0.6 },
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6, 'the newer copy wins when both databases are present')
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 1)

    // Nightly vanishes: the older stable copy is now the only visible row, but it must not overwrite the
    // retained newer version -- on this rescan or the next.
    moveDbFile(nightly, nightly + '.away')
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6, 'an older copy must not overwrite the retained newer version')
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6, 'the retained newer version must survive repeat rescans')
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 1)

    moveDbFile(nightly + '.away', nightly)
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6, 'the returning newer copy keeps the same total')
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 1)
  })
})

test('a stale cross-day copy does not move a retained OpenCode message to its day on a later rescan', async () => {
  await withHome(async (h) => {
    // The newer copy timestamps the shared message Dec 3 ($0.60, later time_updated); the older copy
    // timestamps it Dec 4 ($0.40, earlier time_updated) in the stable database.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-04T08:01:00Z', cost: 0.4 },
    ])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-04T09:00:00Z', cost: 0.6 },
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6, 'the newer cross-day copy wins at first seed')
    assert.equal(st.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(st.days.opencode['2026-12-04'], undefined, 'the older copy day holds nothing at first seed')

    // A new $0.20 Dec 5 message lands in the newer copy's database.
    const nightlyDb = await openSqlite(nightly)
    if (!nightlyDb) return
    const created = Date.parse('2026-12-05T08:00:00Z')
    nightlyDb
      .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        'c-new',
        's1',
        'assistant',
        2,
        created,
        created + 1000,
        JSON.stringify({
          model: { id: 'kimi-k3', providerID: 'opencode-go' },
          tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
          cost: 0.2,
          time: { completed: created + 900 },
          content: 'SECRET TEXT',
        }),
      )
    nightlyDb.close()

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.8, 'the new message adds to the retained newer copy')
    assert.equal(st.days.opencode['2026-12-03']['kimi-k3'].c, 0.6, 'the copied message stays on Dec 3')
    assert.equal(st.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].c, 0.2)
    assert.equal(st.days.opencode['2026-12-04'], undefined, 'no phantom total lands on the older copy day')

    // A rescan with no database changes replays the stable cursor row (Dec 4). That losing candidate must
    // neither replace the retained Dec 3 version nor move it, and Dec 4 must stay empty.
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.8, 'an unchanged rescan must not drop to the older copy')
    assert.equal(st.days.opencode['2026-12-03']['kimi-k3'].c, 0.6, 'the copied message is still on Dec 3 after the rescan')
    assert.equal(st.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].c, 0.2)
    assert.equal(st.days.opencode['2026-12-04'], undefined, 'the older copy day stays empty after the rescan')
  })
})

test('a newer OpenCode update with a lower cost replaces the retained contribution', async () => {
  await withHome(async (h) => {
    const db = await makeOpenCodeDb(h.paths.opencode, [{ id: 'a', at: '2026-12-05T08:00:00Z', cost: 0.6 }])
    if (!db) return
    db.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6)

    // OpenCode recalculates the same message downwards and bumps its time_updated: the newer, cheaper
    // version must replace the retained one, not be held back by it.
    const db2 = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!db2) return
    db2.prepare("UPDATE session_message SET time_updated = ?, data = json_set(data, '$.cost', 0.1) WHERE id = 'a'").run(Date.parse('2026-12-05T08:00:05Z'))
    db2.close()

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.1, 'a newer update with lower cost must replace the retained contribution')
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.1, 'the reduced cost must survive repeat rescans')
  })
})

test('an upgrade from a public-branch state keeps spend from a database absent at upgrade', async () => {
  await withHome(async (h) => {
    const stable = await makeOpenCodeDb(h.paths.opencode, [{ id: 'a-stable', at: '2026-12-05T08:00:00Z', cost: 0.4 }])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDb(h.paths.opencode, 'b-nightly', '2026-12-05T09:00:00Z', 0.6)
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 1)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    // Upgrade from the public branch: the saved state has the $1.00/2 aggregate and cursors but no
    // retention fields and no migration flag, and the nightly database is already absent. The migration
    // must carry the absent share as a remainder instead of rebuilding the day from the visible rows alone.
    moveDbFile(nightly, nightly + '.away')
    const migrated = publicBranchState(st)
    assert.equal(migrated.opencodeMigrated, undefined)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1, 'a database absent at upgrade must not lose its saved spend')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)
    assert.equal(migrated.opencodeMigrated, 1, 'the migration flag is still set after the rebuild')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1, 'the migrated remainder must survive repeat rescans')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    // The database returns: its message consumes the remainder it represents, with no double count.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1, 'a database returning after upgrade must not double count')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)
  })
})

test('upgrade does not double count a message whose older cross-day copy the public scanner counted', async () => {
  await withHome(async (h) => {
    // Public-era shape: only the older copy is visible, so the saved aggregate counts it ($0.40 Dec 4). The
    // newer copy ($0.60 Dec 3, strictly later updated) is in the nightly database that sorts first but was
    // not the copy the public scanner picked.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-04T10:00:01Z', cost: 0.4 },
    ])
    if (!stable) return
    stable.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.4)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 1)

    // Upgrade from the public branch: no retention fields, no migration flag, pack/unpack round-tripped.
    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)
    assert.equal(migrated.opencodeMessages, undefined)
    assert.equal(migrated.opencodeRemainder, undefined)

    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-04T10:00:02Z', cost: 0.6 },
    ])
    if (!nightly) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'the older counted copy must not survive as a remainder beside the winner')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04'], undefined, 'no $0.40 remainder lands on the losing copy day')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'the upgrade result must be stable on replay')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04'], undefined)
  })
})

test('upgrade does not double count a cross-day loser beside an independent message on the losing day', async () => {
  await withHome(async (h) => {
    // Public-era shape: the older copy ($0.40 Dec 4) plus an independent $0.20 Dec 4 message: $0.60/2 saved.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-04T10:00:01Z', cost: 0.4 },
      { id: 'other', at: '2026-12-04T08:30:00Z', cost: 0.2 },
    ])
    if (!stable) return
    stable.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 2)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)
    assert.equal(migrated.opencodeMessages, undefined)
    assert.equal(migrated.opencodeRemainder, undefined)

    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-04T10:00:02Z', cost: 0.6 },
    ])
    if (!nightly) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.8, 'only the winner and the independent message remain')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.2)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.8, 'the upgrade result must be stable on replay')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
  })
})

test('upgrade does not leave a stale-model remainder for the losing copy of a same-day message', async () => {
  await withHome(async (h) => {
    // Public-era shape: the older Dec 5 copy under model stale-kimi ($0.40) is the one counted.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T08:00:01Z', cost: 0.4, model: 'stale-kimi' },
    ])
    if (!stable) return
    stable.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.4)
    assert.equal(st.days.opencode['2026-12-05']['stale-kimi'].n, 1)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)
    assert.equal(migrated.opencodeMessages, undefined)
    assert.equal(migrated.opencodeRemainder, undefined)

    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T08:00:10Z', cost: 0.6, model: 'kimi-k3' },
    ])
    if (!nightly) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'the stale-model copy must not survive as a remainder')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-05']['stale-kimi'], undefined, 'no stale-model remainder bucket remains')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'the upgrade result must be stable on replay')
    assert.equal(migrated.days.opencode['2026-12-05']['stale-kimi'], undefined)
  })
})

test('migration seeding of an unchanged message at the rounding boundary seeds no phantom remainder', async () => {
  await withHome(async (h) => {
    // Raw cost $0.00005 via OpenRouter rounds up to $0.0001 in the saved aggregate (cost and via alike).
    const db = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'a', at: '2026-12-05T08:00:00Z', cost: 0.00005, provider: 'openrouter' },
    ])
    if (!db) return
    db.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    const saved = st.days.opencode['2026-12-05']['kimi-k3']
    assert.equal(saved.c, 0.0001, 'the public saved cost is the rounded raw cost')
    assert.equal(saved.v, 0.0001, 'the public saved via cost is the rounded raw cost')
    assert.equal(saved.n, 1)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)
    assert.equal(migrated.opencodeMessages, undefined)
    assert.equal(migrated.opencodeRemainder, undefined)

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    const row = migrated.days.opencode['2026-12-05']['kimi-k3']
    assert.equal(row.c, 0.0001, 'an unchanged visible message must seed a zero cost remainder')
    assert.equal(row.v, 0.0001, 'an unchanged visible message must seed a zero via remainder')
    assert.equal(row.n, 1)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-05'] ?? {}, {}, 'the seeded remainder is empty in every field')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    const again = migrated.days.opencode['2026-12-05']['kimi-k3']
    assert.equal(again.c, 0.0001, 'the rounded total must be stable on replay')
    assert.equal(again.v, 0.0001)
    assert.equal(again.n, 1)
  })
})

test('upgrade keeps an absent same-day message beside a same-bucket newer copy of another message', async () => {
  await withHome(async (h) => {
    // Public-era shape: stable dup copy $0.40 plus an absent-at-upgrade nightly unique $0.30, same day and
    // model, saved as $0.70/2. The saved aggregate counted exactly one copy of the dup id.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T08:00:01Z', cost: 0.4 },
    ])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDb(h.paths.opencode, 'nightly-only', '2026-12-05T09:00:00Z', 0.3)
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.7)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)
    assert.equal(migrated.opencodeMessages, undefined)
    assert.equal(migrated.opencodeRemainder, undefined)

    // Upgrade: nightly is away, and a third database holds a newer dup copy ($0.40, same day/model bucket,
    // strictly newer updated). Subtracting both winner and same-bucket loser from the one saved copy would
    // erase the absent nightly $0.30; the winner alone accounts for the saved dup share.
    moveDbFile(nightly, nightly + '.away')
    const third = await makeThirdDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T08:00:10Z', cost: 0.4 },
    ])
    if (!third) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.7, 'winner $0.40 plus the absent $0.30 remainder must survive upgrade')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.7)
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.7, 'the same-bucket upgrade result must be stable on rescan')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    // Nightly returns with its $0.30 unique message: it consumes the remainder, with no double count.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.7, 'a returning absent message must consume its remainder, not double count')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)
  })
})

test('upgrade same-bucket seeding with a pricier winner undercounts only by the winner-loser difference', async () => {
  await withHome(async (h) => {
    // Bound: the saved $0.70/2 counted the stable loser ($0.40, same bucket) plus the absent nightly $0.30,
    // not the newer winner ($0.60). Subtracting only the winner leaves a $0.10 remainder, so the total is
    // $0.70/2 -- an undercount of |winner - loser| = $0.20 against the true $0.90 (winner $0.60 + absent
    // $0.30), and never below the winner alone. Subtracting the same-bucket loser too would erase the
    // remainder entirely and drop to the winner alone.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T08:00:01Z', cost: 0.4 },
    ])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDb(h.paths.opencode, 'nightly-only', '2026-12-05T09:00:00Z', 0.3)
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.7)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)
    assert.equal(migrated.opencodeMessages, undefined)
    assert.equal(migrated.opencodeRemainder, undefined)

    moveDbFile(nightly, nightly + '.away')
    const third = await makeThirdDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T08:00:10Z', cost: 0.6 },
    ])
    if (!third) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.7, 'winner $0.60 plus a $0.10 remainder: bounded undercount by |winner-loser|, never below the winner')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.7)
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.7, 'the bounded same-bucket result must be stable on rescan')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)
  })
})

test('upgrade subtracts at most one loser copy per id and bucket, so an unrelated same-bucket row survives', async () => {
  await withHome(async (h) => {
    // A37: the public state saved Dec 4 $0.70/2 = this dup-id copy ($0.40, counted by public) + an unrelated
    // $0.30 Dec 4 row in the nightly database, both Dec 4 same model. At upgrade the unrelated row's database
    // is absent, a third database shows another $0.40 Dec 4 copy of the dup id and a fourth the newer
    // $0.60 Dec 3 winner. The saved aggregate counted the dup id once, so Dec 4 may be debited only one
    // loser copy: remainder $0.30 beside the winner, $0.90/2 in all.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-04T10:00:01Z', cost: 0.4 },
    ])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDb(h.paths.opencode, 'unrelated', '2026-12-04T08:30:00Z', 0.3)
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.7)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 2)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)
    assert.equal(migrated.opencodeMessages, undefined)
    assert.equal(migrated.opencodeRemainder, undefined)

    moveDbFile(nightly, nightly + '.away')
    const third = await makeThirdDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-04T10:00:05Z', cost: 0.4 },
    ])
    if (!third) return
    const fourth = await makeFourthDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-04T10:00:10Z', cost: 0.6 },
    ])
    if (!fourth) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'winner $0.60 Dec 3 plus the unrelated $0.30 Dec 4 remainder must survive upgrade')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.3)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the one-copy-debit upgrade result must be stable on rescan')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)

    // The unrelated row's database returns: its message consumes the remainder it represents.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'a returning unrelated row must consume its remainder, not double count')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
  })
})

test('a day seeded lazily after its database returns does not keep the loser copy beside the retained winner', async () => {
  await withHome(async (h) => {
    // A38: the public state has a $0.40 Dec 4 copy in nightly and $0.50/2 of Dec 5 anchors (copies in both
    // databases, so each database's cursor sits on the Dec 5 anchors). The repair scan with nightly away
    // seeds Dec 5 but leaves Dec 4 wholly missing and therefore unseeded.
    const anchors = [
      { id: 'anchor-a', at: '2026-12-05T08:00:00Z', cost: 0.2 },
      { id: 'anchor-b', at: '2026-12-05T08:30:00Z', cost: 0.3 },
    ]
    const stable = await makeOpenCodeDb(h.paths.opencode, anchors)
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-04T10:00:01Z', cost: 0.4 },
      ...anchors,
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.9)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)

    moveDbFile(nightly, nightly + '.away')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the repair scan keeps the wholly missing Dec 4 aggregate')
    assert.equal(migrated.opencodeRemainder?.['2026-12-05'] !== undefined, true, 'Dec 5 seeded at repair')
    assert.equal(migrated.opencodeRemainder?.['2026-12-04'], undefined, 'Dec 4 stays unseeded while its database is away')

    // A newer $0.60 Dec 3 copy of the Dec 4 message lands in the stable database (updated past its cursor);
    // a scan with nightly still away retains the winner on Dec 3 while Dec 4 remains unseeded.
    const stableDb = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!stableDb) return
    const winnerCreated = Date.parse('2026-12-03T08:00:00Z')
    stableDb
      .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        'shared',
        's1',
        'assistant',
        99,
        winnerCreated,
        Date.parse('2026-12-05T09:00:00Z'),
        JSON.stringify({
          model: { id: 'kimi-k3', providerID: 'opencode-go' },
          tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
          cost: 0.6,
          time: { completed: winnerCreated + 900 },
          content: 'SECRET TEXT',
        }),
      )
    stableDb.close()
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6, 'the Dec 3 winner is retained while nightly is away')
    assert.equal(migrated.opencodeRemainder?.['2026-12-04'], undefined, 'Dec 4 is still unseeded')

    // Nightly returns. Its cursor (the Dec 5 anchors) initially hides the Dec 4 row from the incremental
    // scan, so Dec 4 is not dirty -- but the full-scan seeding collection still sees the eligible loser
    // copy for the winner retained in the previous scan, and round 9 seeds Dec 4 on it in this same scan
    // (saved $0.40 minus loser $0.40 leaves an empty remainder) instead of leaving the duplicate until
    // the updated bump below dirties the day. The old intermediate unseeded step was observational only;
    // the final totals below are unchanged.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'Dec 4 seeds at the return scan, so the final $1.10 total holds immediately instead of an intermediate duplicate')
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'], {}, 'Dec 4 seeded with an empty remainder at the return scan')

    // Advance the stale Dec 4 copy's update past the nightly cursor but below the winner's, then scan:
    // Dec 4 is already seeded (above), so the loser must stay subtracted exactly as at repair seeding --
    // saved $0.40 minus loser $0.40 leaves no remainder beside the Dec 3 winner.
    const nightlyDb = await openSqlite(nightly)
    if (!nightlyDb) return
    nightlyDb.prepare('UPDATE session_message SET time_updated = ? WHERE id = ?').run(Date.parse('2026-12-05T08:45:00Z'), 'shared')
    nightlyDb.close()

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'winner $0.60 Dec 3 plus the $0.50 Dec 5 anchors, with no Dec 4 duplicate')
    assert.equal(migrated.days.opencode['2026-12-04'], undefined, 'no $0.40 remainder stays on the losing copy day')
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'Dec 4 seeded with an empty remainder (saved minus loser)')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 2)

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'the late-seeded result must be stable on rescan')
    assert.equal(agentView(migrated, 'opencode', NOW).all.tokens, 3 * (1000 + 500 + 120), 'exactly three messages are counted')
  })
})

test('round 9: a loser copy restored after its winner was retained seeds the loser day and debits once', async () => {
  await withHome(async (h) => {
    // Round 9, the retained-earlier geometry: the public state counted the $0.40 Dec 4 loser copy of ID
    // shared (in opencode-aaa.db, whose later-updated Dec 5 anchor pins its cursor past the loser) plus an
    // unrelated $0.30 Dec 4 row in nightly: Dec 4 saved $0.70/2. At upgrade both public databases are away
    // and a third database shows the newer $0.60 Dec 3 winner: the winner retains and seeds Dec 3 while
    // Dec 4 stays unseeded. When opencode-aaa.db then returns UNCHANGED (no updated bump, and its cursor
    // hides the loser from the incremental scan, so Dec 4 is not dirty), the eligible loser copy for the
    // already-retained winner must seed Dec 4 in that same scan: saved $0.70 minus the loser $0.40 leaves
    // the unrelated absent $0.30 as remainder. Before this fix Dec 4 stayed unseeded and the loser amount
    // stayed duplicated beside the winner indefinitely.
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
      { id: 'anchor-a', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.2 },
    ])
    if (!aaa) return
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'real-absent', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.3 },
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.9)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.7, 'the public Dec 4 aggregate is the loser copy plus the unrelated row')
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 2)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)

    // Upgrade scan: both public databases away, only the winner's database present. The winner retains on
    // Dec 3 and Dec 4 stays unseeded with its saved aggregate untouched (the transient duplicate while the
    // loser databases are away is unavoidable and not what this ticket is about).
    moveDbFile(aaa, aaa + '.away')
    moveDbFile(nightly, nightly + '.away')
    const third = await makeThirdDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:05Z', cost: 0.6 },
    ])
    if (!third) return
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6, 'the winner is retained while the loser databases are away')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.opencodeRemainder?.['2026-12-04'], undefined, 'Dec 4 stays unseeded while its databases are away')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.7)

    // The loser database returns unchanged: its cursor sits on the later-updated anchor, so the incremental
    // scan dirties only Dec 5 and Dec 4 itself is never dirty. The eligible loser copy for the retained
    // winner must seed Dec 4 now, debiting exactly the loser amount.
    moveDbFile(aaa + '.away', aaa)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    const remainderAfterReturn = migrated.opencodeRemainder
    assert.equal(remainderAfterReturn?.['2026-12-04']?.['kimi-k3']?.c, 0.3, 'Dec 4 seeds on the restored eligible loser: saved $0.70 minus loser $0.40 leaves the unrelated $0.30')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.3)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.2, 'the returning anchor seeds its own day')
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'winner $0.60 plus anchor $0.20 plus the unrelated $0.30 remainder, with no duplicated loser')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'the late-seeded result must be stable on rescan')
    const remainderAfterRescan = migrated.opencodeRemainder
    assert.equal(remainderAfterRescan?.['2026-12-04']?.['kimi-k3']?.c, 0.3, 'the one loser debit must not be taken twice')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
  })
})

/**
 * The A39 rounding-order scenario in one scan order: six unchanged visible rows in one Dec 5 bucket, three
 * per database, all via OpenRouter so cost and via fold identically. `aaaIsStable` picks which database's
 * rows the public-era scan folded first (the `opencode-aaa.db` file); the files are then swapped so the
 * upgrade scan folds the groups in the other order. Returns the upgraded state and the public saved cost.
 */
async function roundingOrderScenario(h: HomeScope, aaaIsStable: boolean): Promise<{ migrated: AgentState; saved: number }> {
  const stableRows = [
    { id: 's1', at: '2026-12-05T08:00:00Z', cost: 0.00025, provider: 'openrouter' },
    { id: 's2', at: '2026-12-05T08:10:00Z', cost: 0.00415, provider: 'openrouter' },
    { id: 's3', at: '2026-12-05T08:20:00Z', cost: 0.00705, provider: 'openrouter' },
  ]
  const nightlyRows = [
    { id: 'n1', at: '2026-12-05T08:30:00Z', cost: 0.00175, provider: 'openrouter' },
    { id: 'n2', at: '2026-12-05T08:40:00Z', cost: 0.00635, provider: 'openrouter' },
    { id: 'n3', at: '2026-12-05T08:50:00Z', cost: 0.00445, provider: 'openrouter' },
  ]
  const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', aaaIsStable ? stableRows : nightlyRows)
  assert.ok(aaa)
  const zzz = await makeNamedDbRows(h.paths.opencode, 'opencode-zzz.db', aaaIsStable ? nightlyRows : stableRows)
  assert.ok(zzz)

  const st = emptyState()
  await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  const saved = st.days.opencode['2026-12-05']['kimi-k3'].c ?? -1
  assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].n, 6)

  const restored = unpackState(packState(publicBranchState(st)))
  assert.ok(restored)
  const migrated = restored!
  assert.equal(migrated.opencodeMigrated, undefined)
  assert.equal(migrated.opencodeMessages, undefined)
  assert.equal(migrated.opencodeRemainder, undefined)

  // The upgrade scans the other group first simply because the sorted file names now swap contents.
  swapDbFiles(h.paths.opencode, 'opencode-aaa.db', 'opencode-zzz.db')
  await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  return { migrated, saved }
}

test('upgrade preserves the saved total exactly when the database scan order reverses the rounding fold', async () => {
  await withHome(async (h) => {
    // A39: the public-era fold (nightly group first, then stable) saved $0.0241 in cost and via; the upgrade
    // folds stable first, whose sequential round4 fold of the same six raw costs is $0.0243. The seeded
    // subtraction is the rebuild's own fold, so the remainder is the signed difference (-$0.0002) and the
    // rebuilt total is the saved total exactly, on this and every later scan.
    const { migrated, saved } = await roundingOrderScenario(h, false)
    assert.equal(saved, 0.0241, 'the public-era saved cost is the nightly-first fold')
    const row = migrated.days.opencode['2026-12-05']['kimi-k3']
    assert.equal(row.n, 6)
    assert.equal(row.c, 0.0241, 'an unchanged visible set must total the saved cost exactly, whatever the scan order')
    assert.equal(row.v, 0.0241, 'the via total must likewise be the saved via cost exactly')
    assert.equal(migrated.opencodeRemainder?.['2026-12-05']?.['kimi-k3']?.c, -0.0002, 'the remainder carries the signed rounding difference')
    assert.equal(migrated.opencodeRemainder?.['2026-12-05']?.['kimi-k3']?.v, -0.0002)

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    const again = migrated.days.opencode['2026-12-05']['kimi-k3']
    assert.equal(again.c, 0.0241, 'the signed-remainder total must be stable on replay')
    assert.equal(again.v, 0.0241)
    assert.equal(again.n, 6)
  })
})

test('upgrade preserves the saved total exactly when the reversed rounding fold is the smaller one', async () => {
  await withHome(async (h) => {
    // The other A39 direction: the public-era fold (stable first) saved $0.0243; the upgrade folds nightly
    // first ($0.0241) and the seeded remainder is the positive $0.0002 difference, again totalling the save.
    const { migrated, saved } = await roundingOrderScenario(h, true)
    assert.equal(saved, 0.0243, 'the public-era saved cost is the stable-first fold')
    const row = migrated.days.opencode['2026-12-05']['kimi-k3']
    assert.equal(row.n, 6)
    assert.equal(row.c, 0.0243, 'the rebuilt total must be the saved cost exactly in this direction too')
    assert.equal(row.v, 0.0243)
    assert.equal(migrated.opencodeRemainder?.['2026-12-05']?.['kimi-k3']?.c, 0.0002, 'the remainder carries the positive rounding difference')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.0243, 'the total must be stable on replay')
  })
})

test('round 6 L1: a loser copy in a new third database does not debit the absent row remainder', async () => {
  await withHome(async (h) => {
    // Round-five blocker 1a: the public state counted ID shared Dec 3 $0.60 in stable (the winner, counted)
    // and ID real-absent Dec 4 $0.30 in nightly (counted). Nightly is away at upgrade: Dec 3 seeds and Dec 4
    // stays unseeded and $0.90/2 survives. A NEW third database then appears holding only ID shared Dec 4
    // $0.40 (updated earlier than the winner): that copy never existed during public accounting, so it must
    // not debit the Dec 4 remainder. The DB-known snapshot captured at the upgrade scan entry is exactly
    // {stable, nightly}; loser copies outside it are never debited, winner retention is unaffected.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.6 },
    ])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'real-absent', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.3 },
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.9)
    assert.equal(st.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 1)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeSeedCursors, undefined, 'a public-branch state has no DB snapshot cursors yet')

    // Upgrade scan with nightly away: Dec 3 seeds, Dec 4 wholly missing at repair stays unseeded, $0.90/2.
    moveDbFile(nightly, nightly + '.away')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the upgrade scan keeps $0.90/2 with nightly away')
    assert.equal(migrated.opencodeRemainder?.['2026-12-03'] !== undefined, true, 'Dec 3 seeded at upgrade')
    assert.equal(migrated.opencodeRemainder?.['2026-12-04'], undefined, 'Dec 4 stays unseeded while nightly is away')
    assert.deepEqual(
      migrated.opencodeSeedCursors,
      {
        [pathKey(join(h.paths.opencode, 'opencode.db'))]: Date.parse('2026-12-05T09:00:03Z'),
        [pathKey(nightly)]: Date.parse('2026-12-05T09:00:02Z'),
      },
      'the snapshot cursors are the public packed cursors of the DB keys present in state.files at the upgrade scan entry',
    )
    const roundTripped = unpackState(packState(migrated))
    assert.ok(roundTripped)
    assert.deepEqual(roundTripped!.opencodeSeedCursors, migrated.opencodeSeedCursors, 'the snapshot cursors survive a pack/unpack round trip')

    // The new third database appears with only the backdated Dec 4 loser copy of the retained winner.
    const third = await makeThirdDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
    ])
    if (!third) return
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the third-database loser must not debit the Dec 4 remainder')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.3, 'the Dec 4 remainder $0.30 stays intact')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    const remainderAfterThird = migrated.opencodeRemainder
    assert.equal(remainderAfterThird?.['2026-12-04']?.['kimi-k3']?.c, 0.3, 'Dec 4 seeds with its full remainder, no loser debit')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the L1 total must be stable on replay')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)

    // Nightly returns: its message consumes the remainder it represents, no double count and no residue.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'nightly returning must keep exactly $0.90/2')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'the Dec 4 remainder empties when its row returns')
  })
})

test('round 6 L2 (P10iii): an uncounted middle-database loser does not debit the unrelated absent bucket', async () => {
  await withHome(async (h) => {
    // Round-five blocker 2 (P10iii): the public state counted, via the first sorted DB (opencode-aaa.db),
    // ID shared Dec 4 $0.40, and an independent $0.30 on Dec 5 in nightly: $0.70/2. The middle database
    // holds an uncounted Dec 5 $0.50 copy of the same id. Construction note: mirroring how Codex's fixture
    // guarantees that copy was never counted, the middle database is added at upgrade here -- it is not in
    // the public state -- so its DB key is outside the upgrade-entry snapshot and its copy can never debit.
    // The aaa copy IS in the snapshot: its Dec 4 debit is the one counted copy, so Dec 4 empties while the
    // unrelated Dec 5 $0.30 survives beside the Dec 3 $0.60 winner ($0.90/2, no negative residue).
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
    ])
    if (!aaa) return
    const nightly = await makeNamedDbRows(h.paths.opencode, 'opencode-nightly.db', [
      { id: 'nightly-only', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.3 },
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.7)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.4)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].c, 0.3)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeSeedCursors, undefined)

    // Upgrade: nightly away, the uncounted middle copy and the Dec 3 winner appear.
    moveDbFile(nightly, nightly + '.away')
    const middle = await makeNamedDbRows(h.paths.opencode, 'opencode-middle.db', [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.5 },
    ])
    if (!middle) return
    const winner = await makeNamedDbRows(h.paths.opencode, 'opencode-winner.db', [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:04Z', cost: 0.6 },
    ])
    if (!winner) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'winner $0.60 Dec 3 plus the unrelated $0.30 Dec 5 remainder must survive')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04'], undefined, 'the eligible aaa loser debits the counted Dec 4 copy exactly')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.3, 'the ineligible middle loser must not debit Dec 5')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    assert.deepEqual(
      migrated.opencodeSeedCursors,
      {
        [pathKey(aaa)]: Date.parse('2026-12-05T09:00:01Z'),
        [pathKey(nightly)]: Date.parse('2026-12-05T09:00:03Z'),
      },
      'the snapshot holds only the public DB cursors, not the middle or winner databases',
    )

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the L2 total must be stable on replay')

    // Nightly returns: the independent row consumes its remainder; no -$0.0001 residue in cost or via.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'nightly returning must keep exactly $0.90/2')
    assert.equal(agentView(migrated, 'opencode', NOW).all.via, 0)
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-05'] ?? {}, {}, 'the Dec 5 remainder empties with no negative residue')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].v ?? 0, 0, 'no negative via residue remains in the rebuilt row')
  })
})

test('round 6 cursor variant: seeding considers a winner below the public cursor on an unsaved day', async () => {
  await withHome(async (h) => {
    // Additional round-five cursor variant (F2 shape): the public state counted the $0.40 Dec 4 loser copy
    // (nightly) plus an independent $0.20 Dec 4 anchor in the winner's database (stable): $0.60/2 all on
    // Dec 4. The anchor's update is LATER than the $0.60 Dec 3 winner's, so the stable (public) cursor sits
    // ahead of the winner. Both databases are present at upgrade, but the incremental query
    // (time_updated >= cursor) and the dirty-day window ({Dec 4}) never see the winner day. While a saved
    // day is unseeded the seeding candidate collection must consider ALL rows, so the winner is retained on
    // its unsaved Dec 3 and the total becomes $0.80/2 split ($0.60 Dec 3 + $0.20 Dec 4).
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
    ])
    if (!nightly) return
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'anchor', at: '2026-12-04T08:30:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.2 },
    ])
    if (!stable) return
    stable.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 2, 'the public aggregate is the loser plus the anchor, all on Dec 4')

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)

    // The winner copy lands in the stable database backdated below its cursor (the anchor's later update).
    const stableDb = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!stableDb) return
    const winnerCreated = Date.parse('2026-12-03T08:00:00Z')
    stableDb
      .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        'shared',
        's1',
        'assistant',
        99,
        winnerCreated,
        Date.parse('2026-12-05T09:00:02Z'),
        JSON.stringify({
          model: { id: 'kimi-k3', providerID: 'opencode-go' },
          tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
          cost: 0.6,
          time: { completed: winnerCreated + 900 },
          content: 'SECRET TEXT',
        }),
      )
    stableDb.close()

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.8, 'the full-scan seeding must retain the below-cursor winner and debit the counted loser')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6, 'the winner lands on its unsaved Dec 3')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.2, 'Dec 4 keeps only the anchor')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.equal(agentView(migrated, 'opencode', NOW).all.tokens, 2 * (1000 + 500 + 120), 'exactly the winner and the anchor are counted')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.8, 'the split total must be stable on replay')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.2)
  })
})

test('round 6 P10(i): a loser-only bucket that rebuilds all-zero is dropped from the day map', async () => {
  await withHome(async (h) => {
    // Round-five P10(i), closest equivalent construction: the public state counted a stale-model copy on
    // Dec 3 saved as $0.0001/1 (via OpenRouter, raw $0.00005). At upgrade that same known-database copy is
    // the visible stale loser with raw cost raised to $0.0002, and a newer $0.60 winner sits on Dec 5 under
    // the real model. Seeding the Dec 3 bucket subtracts the loser from the saved grid unit, leaving a
    // negative money remainder that clamps to an all-zero row at rebuild: that row (and its phantom day)
    // must be dropped, so trackedSince is the earliest REAL retained day. A genuine zero-cost retained row
    // on Dec 4 (tokens > 0) must be kept.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.00005, provider: 'openrouter', model: 'stale-kimi' },
    ])
    if (!stable) return
    stable.close()

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(st.days.opencode['2026-12-03']['stale-kimi'].c, 0.0001)
    assert.equal(st.days.opencode['2026-12-03']['stale-kimi'].v, 0.0001)
    assert.equal(st.days.opencode['2026-12-03']['stale-kimi'].n, 1)

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!

    // The visible stale copy now carries raw $0.0002 (still older than the winner), in its known database.
    const stableDb = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!stableDb) return
    stableDb.prepare("UPDATE session_message SET time_updated = ?, data = json_set(data, '$.cost', 0.0002) WHERE id = 'shared'").run(Date.parse('2026-12-05T09:00:02Z'))
    stableDb.close()
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.6 },
      { id: 'free', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:04Z', cost: 0, model: 'free-model' },
    ])
    if (!nightly) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'only the winner dollar remains')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-03'], undefined, 'the phantom loser-only day must be dropped')
    assert.ok(!JSON.stringify(migrated.days.opencode).includes('stale-kimi'), 'no all-zero stale-model row remains in the day map')
    assert.deepEqual(Object.keys(migrated.days.opencode).sort(), ['2026-12-04', '2026-12-05'], 'only real retained days remain')
    assert.equal(migrated.days.opencode['2026-12-04']['free-model'].n, 1, 'a legitimate zero-cost retained row is kept')
    assert.ok(migrated.days.opencode['2026-12-04']['free-model'].input > 0, 'the zero-cost row carries real tokens')
    assert.equal(agentView(migrated, 'opencode', NOW).trackedSince, '2026-12-04', 'trackedSince is the earliest real retained day, not the phantom day')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'the dropped-zero-row result must be stable on replay')
    assert.equal(migrated.days.opencode['2026-12-03'], undefined)
    assert.equal(agentView(migrated, 'opencode', NOW).trackedSince, '2026-12-04')
  })
})

test('round 7 Blocking 1: a known-database loser finished after public accounting does not debit', async () => {
  await withHome(async (h) => {
    // Codex round-6 Blocking 1, faithful 5832237-equivalent construction: aaa holds the counted shared copy
    // Dec 4 $0.40 (updated Dec 5 09:00:01), nightly an independent Dec 5 $0.30 (updated 09:00:03), and middle
    // a Dec 5 $0.50 copy of the same id (updated 09:00:02) that is UNFINISHED during public accounting. The
    // current scanner standing in for the public one saves $0.70/2 (Dec 4 $0.40 + Dec 5 $0.30) and packs the
    // cursors :01/:02/:03 -- the unfinished middle row still advances its cursor to its updated :02. The
    // middle copy then finishes AFTER public accounting: its completed lands after that packed cursor while
    // time_updated stays :02. It was never counted, so at upgrade it must not debit the Dec 5 bucket, even
    // though its database was known. The aaa copy (completed Dec 4, well under its cursor) was counted and
    // stays eligible: its debit empties Dec 4 exactly.
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
    ])
    if (!aaa) return
    const middle = await makeNamedDbRows(h.paths.opencode, 'opencode-middle.db', [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.5, done: false },
    ])
    if (!middle) return
    const nightly = await makeNamedDbRows(h.paths.opencode, 'opencode-nightly.db', [
      { id: 'nightly-only', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.3 },
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.7, 'the public-era saved total is aaa Dec 4 plus nightly Dec 5')
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.4)
    assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].c, 0.3)
    assert.equal(st.files[pathKey(middle)].o, Date.parse('2026-12-05T09:00:02Z'), 'the middle cursor is packed at its updated time even though it was unfinished')

    // The middle copy finishes after public accounting: completed moves past its packed cursor (:02) while
    // time_updated stays :02.
    const middleDb = await openSqlite(middle)
    if (!middleDb) return
    middleDb.prepare("UPDATE session_message SET data = json_set(data, '$.time.completed', ?) WHERE id = 'shared'").run(Date.parse('2026-12-05T09:00:05Z'))
    middleDb.close()

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!
    assert.equal(migrated.opencodeMigrated, undefined)
    assert.equal(migrated.opencodeSeedCursors, undefined, 'a public-branch state has no snapshot cursors yet')

    // Upgrade: nightly away, and a winner database appears with the newest Dec 3 $0.60 copy of the id.
    moveDbFile(nightly, nightly + '.away')
    const winner = await makeNamedDbRows(h.paths.opencode, 'opencode-winner.db', [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:04Z', cost: 0.6 },
    ])
    if (!winner) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'winner $0.60 Dec 3 plus the preserved Dec 5 $0.30; the finished-later middle copy must not debit Dec 5')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04'], undefined, 'the eligible aaa loser (completed at or under its cursor) debits the counted Dec 4 copy exactly')
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'Dec 4 seeded with an empty remainder (saved minus the aaa loser)')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.3, 'the Dec 5 $0.30 survives: the middle copy completed after its snapshot cursor')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    assert.equal(migrated.opencodeSeedCursors?.[pathKey(aaa)], Date.parse('2026-12-05T09:00:01Z'), 'the snapshot cursor for aaa is its public packed cursor')
    assert.equal(migrated.opencodeSeedCursors?.[pathKey(middle)], Date.parse('2026-12-05T09:00:02Z'), 'the snapshot cursor for middle is its public packed cursor')
    assert.equal(migrated.opencodeSeedCursors?.[pathKey(nightly)], Date.parse('2026-12-05T09:00:03Z'), 'the snapshot cursor for nightly is its public packed cursor')
    assert.equal(migrated.opencodeSeedCursors?.[pathKey(winner)], undefined, 'the winner database added at upgrade is outside the snapshot')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the Blocking-1 result must be stable on replay')

    // Nightly returns: its independent row consumes the preserved remainder exactly, with no residue.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'nightly returning must keep exactly $0.90/2')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-05'] ?? {}, {}, 'the Dec 5 remainder empties exactly, with no -$0.0001 residue')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].v ?? 0, 0, 'no negative via residue remains in the rebuilt row')
  })
})

test('round 7 Blocking 2: seeding runs after restoration even when only unfinished cursor rows are dirty', async () => {
  await withHome(async (h) => {
    // Codex round-6 Blocking 2: aaa holds the counted shared Dec 4 $0.40 (updated Dec 5 09:00:01) and bbb an
    // independent Dec 4 $0.20 (updated 09:00:03), so the public-era saved total is $0.60/2 all on Dec 4 (the
    // 5832237-equivalent sequence: only the counted copies are present at the public-era scan). Each database
    // also has a later UNFINISHED Dec 5 row (updated 09:00:04 / 09:00:05) that advances its public cursor.
    // The bbb Dec 3 $0.60 winner copy (updated 09:00:02, below the bbb cursor) is inserted after the
    // public-era scan, mirroring the copy the public first-wins scanner skipped in favour of aaa.
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
      { id: 'aaa-unfinished', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:04Z', cost: 0, done: false },
    ])
    if (!aaa) return
    const bbb = await makeNamedDbRows(h.paths.opencode, 'opencode-bbb.db', [
      { id: 'indep', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.2 },
      { id: 'bbb-unfinished', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:05Z', cost: 0, done: false },
    ])
    if (!bbb) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6, 'the public-era saved total is $0.60/2 all on Dec 4')
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 2)
    assert.equal(st.files[pathKey(aaa)].o, Date.parse('2026-12-05T09:00:04Z'), 'the aaa cursor sits on its unfinished row')
    assert.equal(st.files[pathKey(bbb)].o, Date.parse('2026-12-05T09:00:05Z'), 'the bbb cursor sits on its unfinished row')

    const bbbDb = await openSqlite(bbb)
    if (!bbbDb) return
    const winnerCreated = Date.parse('2026-12-03T08:00:00Z')
    bbbDb
      .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        'shared',
        's1',
        'assistant',
        99,
        winnerCreated,
        Date.parse('2026-12-05T09:00:02Z'),
        JSON.stringify({
          model: { id: 'kimi-k3', providerID: 'opencode-go' },
          tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
          cost: 0.6,
          time: { completed: winnerCreated + 900 },
          content: 'SECRET TEXT',
        }),
      )
    bbbDb.close()

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!

    // Upgrade with both databases away: Dec 4 stays unseeded, the repair flag is set, totals preserved.
    moveDbFile(aaa, aaa + '.away')
    moveDbFile(bbb, bbb + '.away')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'the upgrade scan with both databases away preserves $0.60/2')
    assert.equal(migrated.opencodeMigrated, 1, 'the repair flag is set at upgrade')
    assert.equal(migrated.opencodeRemainder?.['2026-12-04'], undefined, 'Dec 4 stays unseeded while both databases are away')

    // Restore both databases unchanged. Their cursors sit on the unfinished rows, so the incremental scan
    // adds no dirty day; seeding must still run on this first restored scan and split $0.80/2 by day.
    moveDbFile(aaa + '.away', aaa)
    moveDbFile(bbb + '.away', bbb)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.8, 'the first restored scan seeds immediately: $0.60 Dec 3 winner plus $0.20 Dec 4 indep, no bump needed')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.2)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'Dec 4 seeds with an empty remainder (saved minus indep minus the eligible aaa loser)')
    assert.equal(migrated.files[pathKey(aaa)].o, Date.parse('2026-12-05T09:00:04Z'), 'cursor commit is unchanged: the aaa cursor stays on its unfinished row')
    assert.equal(migrated.files[pathKey(bbb)].o, Date.parse('2026-12-05T09:00:05Z'), 'the bbb cursor stays on its unfinished row')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.8, 'the Blocking-2 result must be stable on replay')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.2)
  })
})

/**
 * Round-8 middle-loser scenario shared by the Blocking 1 and completed-validity fixtures: aaa holds the counted
 * shared copy Dec 4 $0.40 (updated Dec 5 09:00:01, completed 900 ms after its Dec 4 creation), nightly an
 * independent Dec 5 $0.30 (updated 09:00:03), and middle a Dec 5 $0.50 copy of the same id (updated 09:00:02)
 * that is unfinished during the public-era scan, so the saved aggregate is $0.70/2 split $0.40 Dec 4 + $0.30
 * Dec 5 and the middle cursor is packed at :02. After that accounting the middle copy's completion is replaced
 * with `middleCompleted` (its `time_updated` stays :02); at upgrade nightly is away and a winner database
 * appears with the newest Dec 3 $0.60 copy (updated 09:00:04). Only the aaa copy may debit: it is the earliest
 * eligible loser in sorted database order and the one copy the saved aggregate counted for the id. Dec 5's
 * $0.30 is an unrelated absent row and must survive, and nightly's return must leave exactly $0.90/2. A
 * legitimately finished copy with the small positive completed time (created + 900 ms, the aaa and Blocking 1
 * middle copies) stays eligible, which the emptied Dec 4 bucket below proves.
 */
async function round8MiddleLoserScenario(h: HomeScope, middleCompleted: number | string | false): Promise<void> {
  const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
    { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
  ])
  if (!aaa) return
  const middle = await makeNamedDbRows(h.paths.opencode, 'opencode-middle.db', [
    { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.5, done: false },
  ])
  if (!middle) return
  const nightly = await makeNamedDbRows(h.paths.opencode, 'opencode-nightly.db', [
    { id: 'nightly-only', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.3 },
  ])
  if (!nightly) return

  const st = emptyState()
  await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.7, 'the public-era saved total is aaa Dec 4 plus nightly Dec 5')
  assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.4)
  assert.equal(st.days.opencode['2026-12-05']['kimi-k3'].c, 0.3)
  assert.equal(st.files[pathKey(middle)].o, Date.parse('2026-12-05T09:00:02Z'), 'the middle cursor is packed at its updated time even though it was unfinished')

  const middleDb = await openSqlite(middle)
  if (!middleDb) return
  if (middleCompleted === false) middleDb.prepare("UPDATE session_message SET data = json_set(data, '$.time.completed', json('false')) WHERE id = 'shared'").run()
  else middleDb.prepare("UPDATE session_message SET data = json_set(data, '$.time.completed', ?) WHERE id = 'shared'").run(middleCompleted)
  middleDb.close()

  const restored = unpackState(packState(publicBranchState(st)))
  assert.ok(restored)
  const migrated = restored!
  assert.equal(migrated.opencodeMigrated, undefined)
  assert.equal(migrated.opencodeSeedCursors, undefined, 'a public-branch state has no snapshot cursors yet')

  moveDbFile(nightly, nightly + '.away')
  const winner = await makeNamedDbRows(h.paths.opencode, 'opencode-winner.db', [
    { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:04Z', cost: 0.6 },
  ])
  if (!winner) return

  await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'winner $0.60 Dec 3 plus the preserved Dec 5 $0.30; at most one eligible loser debit for the id')
  assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
  assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
  assert.equal(migrated.days.opencode['2026-12-04'], undefined, 'the eligible aaa loser (completed 900 ms after creation, at or under its cursor) debits the counted Dec 4 copy exactly')
  assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'Dec 4 seeded with an empty remainder (saved minus the aaa loser)')
  assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.3, 'the Dec 5 $0.30 survives: the middle copy must not also debit')
  assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
  assert.equal(migrated.opencodeSeedCursors?.[pathKey(aaa)], Date.parse('2026-12-05T09:00:01Z'), 'the snapshot cursor for aaa is its public packed cursor')
  assert.equal(migrated.opencodeSeedCursors?.[pathKey(middle)], Date.parse('2026-12-05T09:00:02Z'), 'the snapshot cursor for middle is its public packed cursor')
  assert.equal(migrated.opencodeSeedCursors?.[pathKey(nightly)], Date.parse('2026-12-05T09:00:03Z'), 'the snapshot cursor for nightly is its public packed cursor')
  assert.equal(migrated.opencodeSeedCursors?.[pathKey(winner)], undefined, 'the winner database added at upgrade is outside the snapshot')

  await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the middle-loser result must be stable on replay')

  moveDbFile(nightly + '.away', nightly)
  await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'nightly returning must keep exactly $0.90/2')
  assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
  assert.deepEqual(migrated.opencodeRemainder?.['2026-12-05'] ?? {}, {}, 'the Dec 5 remainder empties exactly, with no -$0.0001 residue')
  assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].v ?? 0, 0, 'no negative via residue remains in the rebuilt row')
}

test('round 8 Blocking 1: an already-finished but uncounted middle copy does not also debit', async () => {
  await withHome(async (h) => {
    // Codex round-7 Blocking 1: both the aaa (Dec 4) and middle (Dec 5) copies finished at or under their
    // snapshot cursors, yet the saved aggregate counted the id once, from aaa. Exactly one debit per seeded
    // id across all buckets may happen, and it is the earliest database's copy. The middle copy's completion
    // backdated to its creation + 900 ms (Dec 5, at or under its :02 cursor) stands in for the copy that was
    // already finished and skipped by the public first-wins scan.
    await round8MiddleLoserScenario(h, Date.parse('2026-12-05T08:00:00.900Z'))
  })
})

test('round 8 completed validity: a JSON false completion does not debit', async () => {
  await withHome(async (h) => {
    // The middle copy finishes after public accounting with completion JSON false, which SQLite extracts as
    // numeric 0. A zero completion is not a finished-at-public-time copy, so only the aaa debit may happen.
    await round8MiddleLoserScenario(h, false)
  })
})

test('round 8 completed validity: a numeric zero completion does not debit', async () => {
  await withHome(async (h) => {
    // The middle copy finishes after public accounting with completion numeric 0: likewise ineligible, while
    // the aaa copy's small positive completed time (creation + 900 ms) remains the one legitimate debit.
    await round8MiddleLoserScenario(h, 0)
  })
})

test('round 8 completed validity: a numeric string completion does not debit', async () => {
  await withHome(async (h) => {
    // A numeric-string completion must not be coerced into eligibility: it stays ineligible, as it was when
    // the Codex probes showed the string variant preserving the saved bucket.
    await round8MiddleLoserScenario(h, String(Date.parse('2026-12-05T08:00:00.900Z')))
  })
})

test('round 8 Blocking 2: a loser-only saved day seeds on restoration without a dirty bump', async () => {
  await withHome(async (h) => {
    // Codex round-7 Blocking 2: the public-era scan counted only the aaa shared copy ($0.40 Dec 4); each
    // database's cursor sits on a later unfinished Dec 5 row (aaa 09:00:04, bbb 09:00:05). The bbb Dec 3
    // $0.60 winner copy (updated 09:00:02, below the bbb cursor) is inserted after the public-era scan,
    // standing in for the copy the public first-wins scanner skipped for aaa. Both databases are then away
    // at upgrade, so neither Dec 3 nor Dec 4 seeds; on restoration the full scan collects the winner (Dec 3,
    // unsaved) and the eligible aaa loser (Dec 4, saved, loser-only) in one pass, and the loser alone must
    // seed Dec 4 -- no dirty day, no winner or retained entry lands on it.
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
      { id: 'aaa-unfinished', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:04Z', cost: 0, done: false },
    ])
    if (!aaa) return
    const bbb = await makeNamedDbRows(h.paths.opencode, 'opencode-bbb.db', [
      { id: 'bbb-unfinished', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:05Z', cost: 0, done: false },
    ])
    if (!bbb) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.4, 'the public-era saved total is the counted aaa copy only')
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.equal(st.files[pathKey(aaa)].o, Date.parse('2026-12-05T09:00:04Z'), 'the aaa cursor sits on its unfinished row')
    assert.equal(st.files[pathKey(bbb)].o, Date.parse('2026-12-05T09:00:05Z'), 'the bbb cursor sits on its unfinished row')

    const bbbDb = await openSqlite(bbb)
    if (!bbbDb) return
    const winnerCreated = Date.parse('2026-12-03T08:00:00Z')
    bbbDb
      .prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        'shared',
        's1',
        'assistant',
        99,
        winnerCreated,
        Date.parse('2026-12-05T09:00:02Z'),
        JSON.stringify({
          model: { id: 'kimi-k3', providerID: 'opencode-go' },
          tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
          cost: 0.6,
          time: { completed: winnerCreated + 900 },
          content: 'SECRET TEXT',
        }),
      )
    bbbDb.close()

    const restored = unpackState(packState(publicBranchState(st)))
    assert.ok(restored)
    const migrated = restored!

    moveDbFile(aaa, aaa + '.away')
    moveDbFile(bbb, bbb + '.away')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.4, 'the upgrade scan with both databases away preserves $0.40/1')
    assert.equal(migrated.opencodeMigrated, 1, 'the repair flag is set at upgrade')
    assert.equal(migrated.opencodeRemainder?.['2026-12-04'], undefined, 'Dec 4 stays unseeded while both databases are away')
    assert.equal(migrated.opencodeRemainder?.['2026-12-03'], undefined, 'Dec 3 was never visible, so it does not seed either')

    moveDbFile(aaa + '.away', aaa)
    moveDbFile(bbb + '.away', bbb)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'the first restored scan seeds Dec 3 via its winner and Dec 4 via the eligible loser alone: $0.60/1, no duplicate')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
    assert.equal(migrated.days.opencode['2026-12-04'], undefined, 'the counted Dec 4 copy is debited exactly by the aaa loser')
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'Dec 4 seeded via the loser trigger with a clamped empty remainder, so the full-scan phase terminates for it')
    assert.equal(migrated.files[pathKey(aaa)].o, Date.parse('2026-12-05T09:00:04Z'), 'cursor commit is unchanged: the aaa cursor stays on its unfinished row')
    assert.equal(migrated.files[pathKey(bbb)].o, Date.parse('2026-12-05T09:00:05Z'), 'the bbb cursor stays on its unfinished row')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'the loser-only late seed must be stable on replay')
    assert.equal(migrated.days.opencode['2026-12-04'], undefined)
  })
})

test('round 10 S1: a loser returning after its day seeded consumes the seeded remainder exactly once', async () => {
  await withHome(async (h) => {
    // Hole A (seeded-day variant): the public state counted the $0.40 Dec 4 loser copy of ID shared (in
    // opencode-aaa.db, its later-updated Dec 5 anchor pinning the cursor past the loser) plus an unrelated
    // $0.30 Dec 4 row in nightly and the $0.20 Dec 5 anchor: Dec 4 saved $0.70/2, total $0.90. At upgrade
    // opencode-aaa.db is away and a third database shows the newer $0.60 Dec 3 winner: the winner retains
    // while Dec 4 seeds from the visible nightly row alone, so its remainder still carries the loser amount
    // as absent remainder. When the loser database then returns unchanged (its cursor hides the loser from
    // the incremental scan, so Dec 4 is never dirty), the returning loser copy must consume that remainder
    // exactly once: Dec 4 falls to the unrelated $0.30 and the total to $1.10, stable on rescan and on a
    // further flap of the loser database. Before the ledger/reappearance fix the $0.40 stayed duplicated
    // beside the winner indefinitely ($1.50).
    const stable = await makeOpenCodeDb(h.paths.opencode, [{ id: 'anchor-a', at: '2026-12-05T08:00:00Z', cost: 0.2 }])
    if (!stable) return
    stable.close()
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
      { id: 'anchor-a', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.2 },
    ])
    if (!aaa) return
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'real-absent', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.3 },
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.9)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.7, 'the public Dec 4 aggregate is the loser copy plus the unrelated row')
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 2)

    const migrated = publicBranchState(st)
    delete migrated.opencodeDebitedIds
    assert.equal(migrated.opencodeMigrated, undefined)

    // Upgrade scan: the loser database is away, nightly is present. The winner retains on Dec 3 and Dec 4
    // seeds while the loser database is away, its remainder carrying the loser amount.
    moveDbFile(aaa, aaa + '.away')
    const third = await makeThirdDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:05Z', cost: 0.6 },
    ])
    if (!third) return
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6, 'the winner is retained while the loser database is away')
    assert.equal(migrated.opencodeRemainder?.['2026-12-04']?.['kimi-k3']?.c, 0.4, 'Dec 4 seeded while the loser database was away: its remainder carries the loser amount')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.7)
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.5, 'the transient duplicate while the loser database is away is the seeded remainder itself')

    // The loser database returns unchanged: no updated bump, Dec 4 never dirty. The reappearance
    // consumption pass must debit the seeded Dec 4 remainder by exactly the loser amount, once.
    moveDbFile(aaa + '.away', aaa)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'winner $0.60 plus anchor $0.20 plus the unrelated $0.30, with the seeded-day duplicate consumed')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.3)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'the consumed Dec 4 remainder is empty')
    assert.ok(((migrated as AgentState).opencodeDebitedIds ?? []).includes('shared'), 'the consumption debit is recorded in the ledger')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'the consumed seeded-day result must be stable on rescan')

    // A further flap of the loser database must not debit again: the ledger holds the id.
    moveDbFile(aaa, aaa + '.away')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1)
    moveDbFile(aaa + '.away', aaa)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'a returning loser database must not debit a second time')
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'no second debit lands on the Dec 4 remainder')
  })
})

test('round 10 S1b: a corrupt reappeared database neither debits nor strands the duplicate; fixing it lets the pass land once', async () => {
  await withHome(async (h) => {
    // The S1 seeded-day geometry, plus a snapshot-known opencode-zzz.db (valid and empty during public
    // accounting, so the snapshot includes it at cursor 0). At the return scan zzz's bytes are garbage:
    // its scan-phase read fails the whole OpenCode scan, so the consumption pass must not run at all
    // (no partial debit), presence flags stay untouched, and once zzz is valid again the very next scan
    // retries the pass and consumes the seeded remainder exactly once. If a pass ever DID throw midway
    // (a later database failing after an earlier one debited), its finally rebuild keeps the debited
    // day's aggregate consistent instead of leaving the duplicate stranded under a ledger mark.
    const stable = await makeOpenCodeDb(h.paths.opencode, [{ id: 'anchor-a', at: '2026-12-05T08:00:00Z', cost: 0.2 }])
    if (!stable) return
    stable.close()
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
      { id: 'anchor-a', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.2 },
    ])
    if (!aaa) return
    const nightly = await makeNightlyDbRows(h.paths.opencode, [
      { id: 'real-absent', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.3 },
    ])
    if (!nightly) return
    const zzz = await makeNamedDbRows(h.paths.opencode, 'opencode-zzz.db', [])
    if (!zzz) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.9)

    const migrated = publicBranchState(st)
    delete migrated.opencodeDebitedIds
    assert.equal(migrated.opencodeMigrated, undefined)

    moveDbFile(aaa, aaa + '.away')
    moveDbFile(zzz, zzz + '.away')
    const third = await makeThirdDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:05Z', cost: 0.6 },
    ])
    if (!third) return
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(migrated.opencodeRemainder?.['2026-12-04']?.['kimi-k3']?.c, 0.4, 'Dec 4 seeded with the loser amount in its remainder')

    // aaa returns valid, zzz returns as garbage. The scan fails on zzz before any consumption: no debit
    // may land (ledger untouched for shared, Dec 4 aggregate and remainder unchanged).
    moveDbFile(aaa + '.away', aaa)
    writeFileSync(zzz, 'not a database')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.5, 'a failed scan must not partially debit')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.7)
    assert.equal(migrated.opencodeRemainder?.['2026-12-04']?.['kimi-k3']?.c, 0.4)
    assert.ok(!((migrated as AgentState).opencodeDebitedIds ?? []).includes('shared'), 'no ledger mark from the failed scan')

    // Repair zzz (valid empty database again): presence flags were untouched by the failed scan, so the
    // next scan retries the whole pass and consumes the seeded remainder exactly once.
    const zzzFixed = await makeNamedDbRows(h.paths.opencode, 'opencode-zzz.db', [])
    if (!zzzFixed) return
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'the retried pass consumes the seeded duplicate exactly once')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.3)
    assert.ok(((migrated as AgentState).opencodeDebitedIds ?? []).includes('shared'))
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.1, 'stable on rescan after the retry')
  })
})

test('round 10 S2: a second loser database returning after the first debit does not debit again', async () => {
  await withHome(async (h) => {
    // Hole B (flapping double-debit): the public state counted ID shared Dec 4 $0.40 in opencode-aaa.db
    // (L1) and an unrelated $0.30 Dec 5 row in nightly; the middle database's Dec 5 $0.50 copy (L2) was
    // unfinished during public accounting (its cursor still packed). At upgrade nightly and middle are
    // away and a winner database appears with the newest Dec 3 $0.60 copy: seeding debits L1 exactly
    // (Dec 4 empties) while Dec 5 stays unseeded with its unrelated $0.30 intact. Then the first loser
    // database goes away and the second returns with L2, whose bucket (Dec 5) holds that unrelated
    // remainder: L2 must not debit, because the id's one debit is already recorded in the ledger.
    // Before the ledger fix L2 seeded Dec 5 and erased the unrelated $0.30 (total $0.60).
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
    ])
    if (!aaa) return
    const middle = await makeNamedDbRows(h.paths.opencode, 'opencode-middle.db', [
      { id: 'shared', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.5, done: false },
    ])
    if (!middle) return
    const nightly = await makeNamedDbRows(h.paths.opencode, 'opencode-nightly.db', [
      { id: 'nightly-only', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.3 },
    ])
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.7, 'the public-era saved total is the aaa Dec 4 copy plus the nightly Dec 5 row')
    assert.equal(st.files[pathKey(middle)].o, Date.parse('2026-12-05T09:00:02Z'), 'the middle cursor is packed at its updated time even though it was unfinished')

    // The middle copy finishes after public accounting, completed at or under its packed cursor.
    const middleDb = await openSqlite(middle)
    if (!middleDb) return
    middleDb.prepare("UPDATE session_message SET data = json_set(data, '$.time.completed', ?) WHERE id = 'shared'").run(Date.parse('2026-12-05T08:00:00.900Z'))
    middleDb.close()

    const migrated = publicBranchState(st)
    delete migrated.opencodeDebitedIds
    assert.equal(migrated.opencodeMigrated, undefined)

    // Upgrade: middle and nightly away, aaa present, the Dec 3 winner appears. L1 debits at seeding.
    moveDbFile(middle, middle + '.away')
    moveDbFile(nightly, nightly + '.away')
    const winner = await makeNamedDbRows(h.paths.opencode, 'opencode-winner.db', [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:04Z', cost: 0.6 },
    ])
    if (!winner) return
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'winner $0.60 plus the preserved Dec 5 $0.30')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-04'], undefined, 'L1 debited the counted Dec 4 copy exactly at seeding')
    assert.equal(migrated.opencodeRemainder?.['2026-12-05'], undefined, 'Dec 5 stays unseeded while its databases are away')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.3)

    // The first loser database goes away; nothing changes.
    moveDbFile(aaa, aaa + '.away')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9)
    assert.equal(migrated.opencodeRemainder?.['2026-12-05'], undefined, 'Dec 5 is still unseeded')

    // The second loser database returns with L2 in the Dec 5 bucket holding the unrelated remainder.
    // The ledger must stop L2 from debiting it again.
    moveDbFile(middle + '.away', middle)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'L2 must not debit a second time: the unrelated Dec 5 $0.30 stays intact')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].c, 0.3)
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    const remainderAfterMiddleReturn = migrated.opencodeRemainder
    assert.equal(remainderAfterMiddleReturn?.['2026-12-05']?.['kimi-k3']?.c, 0.3, 'Dec 5 seeds with its full unrelated remainder, no L2 debit')
    assert.ok(((migrated as AgentState).opencodeDebitedIds ?? []).includes('shared'), 'the one L1 debit is recorded in the ledger')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the flapping result must be stable on rescan')

    // Nightly returns: its independent row consumes the preserved remainder exactly.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'nightly returning must keep exactly $0.90/2')
    assert.equal(migrated.days.opencode['2026-12-05']['kimi-k3'].n, 1)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-05'] ?? {}, {}, 'the Dec 5 remainder empties when its row returns')
  })
})

test('round 10 S3: forgetting OpenCode clears the ledger, and a later seeding debit is taken once', async () => {
  await withHome(async (h) => {
    // The A37 fixture driven to its debited upgrade result (winner $0.60 Dec 3, unrelated $0.30 Dec 4
    // remainder, $0.90/2; the stable Dec 4 loser debit is the id's one debit). Forgetting OpenCode must
    // clear the ledger alongside the retained messages and remainders. Restoring the saved Dec 4
    // aggregate as an unseeded day (the lazy-seeding shape after a forget: days and retention were
    // cleared, the snapshot cursors are kept by forget as before) must then debit legitimately once
    // more -- if the ledger entry survived the forget, that debit would be suppressed and Dec 4 would
    // keep the duplicated $0.40.
    const stable = await makeOpenCodeDb(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-04T10:00:01Z', cost: 0.4 },
    ])
    if (!stable) return
    stable.close()
    const nightly = await makeNightlyDb(h.paths.opencode, 'unrelated', '2026-12-04T08:30:00Z', 0.3)
    if (!nightly) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.7)
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].n, 2)

    const migrated = publicBranchState(st)
    delete migrated.opencodeDebitedIds
    assert.equal(migrated.opencodeMigrated, undefined)

    moveDbFile(nightly, nightly + '.away')
    const third = await makeThirdDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-04T08:00:00Z', updated: '2026-12-04T10:00:05Z', cost: 0.4 },
    ])
    if (!third) return
    const fourth = await makeFourthDbRows(h.paths.opencode, [
      { id: 'shared', at: '2026-12-03T08:00:00Z', updated: '2026-12-04T10:00:10Z', cost: 0.6 },
    ])
    if (!fourth) return

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the A37 upgrade result holds before the forget')
    assert.ok(((migrated as AgentState).opencodeDebitedIds ?? []).includes('shared'), 'the seeding debit is recorded in the ledger')

    assert.equal(forgetAgent(migrated, 'opencode'), true)
    assert.deepEqual(migrated.opencodeDebitedIds, [], 'forget clears the debit ledger')
    assert.deepEqual(migrated.opencodeMessages, {})
    assert.deepEqual(migrated.opencodeRemainder, {})
    assert.deepEqual(migrated.days.opencode, {})

    // A saved aggregate for Dec 4 again, still unseeded, with the databases as at the A37 upgrade
    // (nightly away): seeding must debit the stable loser once and repopulate the ledger.
    migrated.days.opencode = { '2026-12-04': { 'kimi-k3': { input: 2000, cacheRead: 1000, cacheWrite5m: 0, cacheWrite1h: 0, output: 240, n: 2, c: 0.7 } } }
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the post-forget seeding debit is not suppressed: winner $0.60 plus the unrelated $0.30 remainder')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.3)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.equal(migrated.opencodeRemainder?.['2026-12-04']?.['kimi-k3']?.c, 0.3)
    assert.ok(((migrated as AgentState).opencodeDebitedIds ?? []).includes('shared'), 'the ledger repopulates only via the legit post-forget seeding debit')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the post-forget result must be stable on rescan')

    // The unrelated row's database returns: its message consumes the remainder it represents.
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'a returning unrelated row must consume its remainder, not double count')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
  })
})

test('round 10 S4: the debit ledger and DB presence flags round-trip, and malformed values drop safely', () => {
  assert.deepEqual(emptyState().opencodeDebitedIds, [], 'a fresh state starts with an empty ledger')

  const st = emptyState()
  const keyA = pathKey('/some/opencode.db')
  const keyB = pathKey('/some/opencode-nightly.db')
  st.opencodeDebitedIds = ['shared', 'other']
  st.files[keyA] = { k: 'opencode', o: 123, present: true }
  st.files[keyB] = { k: 'opencode', o: 456, present: false }
  const back = unpackState(packState(st))
  assert.ok(back)
  assert.deepEqual(back!.opencodeDebitedIds, st.opencodeDebitedIds, 'the ledger (exact id strings) survives a pack/unpack round trip')
  assert.equal('opencodeCountedSeen' in back!, false, 'no counted-Seen field is persisted any more; the live seen pairs carry the evidence')
  assert.equal(back!.files[keyA].present, true, 'a present=true flag survives the round trip')
  assert.equal(back!.files[keyB].present, false, 'a present=false flag survives the round trip')

  // A malformed ledger field is dropped whole, and a pre-ledger state unpacks with no ledger (treated empty).
  const malformed = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
  malformed.opencodeDebitedIds = 'not-an-array'
  const cleaned = unpackState([JSON.stringify(malformed)])
  assert.ok(cleaned)
  assert.equal(cleaned!.opencodeDebitedIds, undefined, 'a malformed ledger field is dropped')

  const entries = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
  entries.opencodeDebitedIds = [42, 'shared', null, 7, 'other']
  const filtered = unpackState([JSON.stringify(entries)])
  assert.ok(filtered)
  assert.deepEqual(filtered!.opencodeDebitedIds, ['shared', 'other'], 'only string ledger entries survive unpack; numeric hash-era entries drop as absent')

  entries.opencodeFoldedRows = [
    ['2026-12-03', 'kimi-k3', 111, 0, 0, 0, 1, 0.11, 1],
    ['2026-12-04', 'kimi-k3', 222, 0, 0, 0, 2, 0.22, 0],
  ]
  entries.opencodeFoldedMessages = [null, [0, 123], null, null, [1, 456]]
  const aligned = unpackState([JSON.stringify(entries)])
  assert.ok(aligned)
  assert.deepEqual(aligned!.opencodeDebitedIds, ['shared', 'other'])
  assert.deepEqual(aligned!.opencodeFoldedMessages, [[0, 123], [1, 456]], 'filtering invalid ledger ids preserves their folded slots')

  entries.opencodeDebitedIds = 'not-an-array'
  const noLedger = unpackState([JSON.stringify(entries)])
  assert.ok(noLedger)
  assert.equal(noLedger!.opencodeFoldedMessages, undefined, 'folded slots without a usable id ledger are discarded')

  // A counted-Seen value saved beside the state by an older build is dropped at unpack whatever its shape:
  // the field no longer exists, so neither a well-formed map nor a malformed one is kept or trusted.
  for (const legacy of [{ [String(hash32('opencode:shared'))]: 491234, '42': 491235 }, 'not-a-map', { good: 491234, bad: 'nope', negative: -1, nil: null }]) {
    const withLegacy = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
    withLegacy.opencodeCountedSeen = legacy
    const cleaned = unpackState([JSON.stringify(withLegacy)])
    assert.ok(cleaned)
    assert.equal('opencodeCountedSeen' in cleaned!, false, 'a legacy counted-Seen field is dropped at unpack')
  }

  const preLedger = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
  delete preLedger.opencodeDebitedIds
  const old = unpackState([JSON.stringify(preLedger)])
  assert.ok(old)
  assert.equal(old!.opencodeDebitedIds, undefined, 'a pre-ledger state has no ledger field')

  // A malformed presence flag drops on its own; the file entry itself is kept.
  const badPresent = JSON.parse(JSON.stringify(st)) as Record<string, unknown>
  ;(badPresent.files as Record<string, Record<string, unknown>>)[keyA].present = 'yes'
  const presentBack = unpackState([JSON.stringify(badPresent)])
  assert.ok(presentBack)
  assert.equal(presentBack!.files[keyA].present, undefined, 'a non-boolean presence flag is dropped')
  assert.equal(presentBack!.files[keyA].o, 123, 'the file entry itself survives')
})

/**
 * Round 9: the `state.seen` evidence the 5832237 public scanner would have saved for the given counted
 * copies -- `[hash32('opencode:' + id), hour bucket of its creation, ...]`, the first counted copy per id
 * in sorted database order (that scanner called `seen.has(ev.key, ev.t)`). The current scanner standing in
 * for it does not populate Seen for OpenCode, so a fixture that needs counted-copy evidence injects it here
 * on the stripped public-branch state, exactly as a round-tripped public state would unpack.
 */
function injectCountedSeen(state: AgentState, counted: [string, string][]): void {
  state.seen = counted.flatMap(([id, at]) => [hash32(`opencode:${id}`), Math.floor(Date.parse(at) / 3_600_000)])
}

/** Inserts one finished OpenCode v2 row into an existing database (session `s1`), below or above its cursor. */
async function insertFinishedRow(dbPath: string, row: { id: string; at: string; updated: string; cost: number }): Promise<void> {
  const db = await openSqlite(dbPath)
  assert.ok(db)
  const created = Date.parse(row.at)
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    row.id,
    's1',
    'assistant',
    99,
    created,
    Date.parse(row.updated),
    JSON.stringify({
      model: { id: 'kimi-k3', providerID: 'opencode-go' },
      tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
      cost: row.cost,
      time: { completed: created + 900 },
      content: 'SECRET TEXT',
    }),
  )
  db.close()
}

test('round 9 Fix 1: a restored winner below its database cursor upserts in the reappearance pass', async () => {
  await withHome(async (h) => {
    // Codex round-8 Blocking 1: aaa holds x Dec 3 $0.40 (updated Dec 5 09:00:01), a visible Dec 4 $0.20
    // (updated 09:00:02) and an unfinished cursor row (updated 09:00:05); bbb holds x Dec 4 $0.60 (updated
    // 09:00:03, below its unfinished cursor row at 09:00:06). Public accounting (aaa first, Seen first-wins)
    // saved $0.60/2 split $0.40 Dec 3 + $0.20 Dec 4. Standing in for it with the current scanner, bbb starts
    // without its x copy (the copy the public scanner skipped) and that copy is inserted afterwards, below
    // the bbb cursor its unfinished row pinned.
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'x', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
      { id: 'visible', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.2 },
      { id: 'aaa-unfinished', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:05Z', cost: 0, done: false },
    ])
    if (!aaa) return
    const bbb = await makeNamedDbRows(h.paths.opencode, 'opencode-bbb.db', [
      { id: 'bbb-unfinished', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:06Z', cost: 0, done: false },
    ])
    if (!bbb) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.6, 'the public-era saved total is $0.60 split $0.40 Dec 3 + $0.20 Dec 4')
    assert.equal(st.files[pathKey(bbb)].o, Date.parse('2026-12-05T09:00:06Z'), 'the bbb cursor sits on its unfinished row, ahead of the winner copy')

    await insertFinishedRow(bbb, { id: 'x', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.6 })

    const migrated = publicBranchState(st)
    moveDbFile(bbb, bbb + '.away')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.6, 'upgrade with bbb away seeds both saved days and keeps $0.60/2')
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.4)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.2)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-03'] ?? {}, {}, 'Dec 3 seeds with an empty remainder (saved minus the aaa x copy retained)')
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'Dec 4 seeds with an empty remainder (saved minus the visible row)')
    assert.equal(migrated.opencodeMessages?.['x'].date, '2026-12-03')
    assert.equal(migrated.opencodeMessages?.['x'].cost, 0.4)

    // bbb returns unchanged: the incremental scan sees only its unfinished cursor row, so no dirty day and
    // no rebuild. The reappearance pass finds the newer x copy and must upsert it (it beats the retained
    // copy on `time_updated`), rebuilding both affected days -- expected $0.80/2 both on Dec 4 immediately.
    moveDbFile(bbb + '.away', bbb)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.8, 'the restored winner lands on the first restored scan: $0.80/2')
    assert.equal(migrated.days.opencode['2026-12-03'], undefined, 'Dec 3 empties once its retained copy is replaced by the Dec 4 winner')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.8)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 2)
    assert.equal(migrated.opencodeMessages?.['x'].date, '2026-12-04')
    assert.equal(migrated.opencodeMessages?.['x'].cost, 0.6)
    assert.ok(!(((migrated as AgentState).opencodeDebitedIds ?? []) as unknown[]).includes('x'), 'a winner upsert is not a loser debit and marks no ledger entry')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.8, 'the restored-winner result must be stable on replay')

    const replayed = unpackState(packState(migrated))
    assert.ok(replayed)
    await scanAgents(replayed!, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(replayed!, 'opencode', NOW).all.cost, 0.8, 'the restored-winner result must survive a pack/unpack round trip')
    assert.equal(replayed!.opencodeMessages?.['x'].date, '2026-12-04')
  })
})

test('round 9 Fix 1b: a below-cursor new id in a returning database is retained and consumes its seeded remainder share', async () => {
  await withHome(async (h) => {
    // The no-retained-entry half of Fix 1: aaa holds x Dec 3 $0.40 (updated 09:00:01) and visible Dec 4
    // $0.20 (updated 09:00:02) with an unfinished cursor row (09:00:06); bbb holds an independent Dec 4
    // $0.30 copy (updated 09:00:03) below its own unfinished cursor row (09:00:07). Public saved $0.90/3
    // ($0.40 Dec 3, $0.50 Dec 4). At upgrade bbb is away, so Dec 4 seeds from the visible row alone and its
    // remainder carries the $0.30 share of the then-absent id. When bbb returns unchanged the incremental
    // scan never collects that id (its update sits below the bbb cursor) and no dirty day names it, so the
    // reappearance pass must retain it -- consuming the remainder share it represents, not duplicating it.
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: 'x', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.4 },
      { id: 'visible', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.2 },
      { id: 'aaa-unfinished', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:06Z', cost: 0, done: false },
    ])
    if (!aaa) return
    const bbb = await makeNamedDbRows(h.paths.opencode, 'opencode-bbb.db', [
      { id: 'night', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.3 },
      { id: 'bbb-unfinished', at: '2026-12-05T08:00:00Z', updated: '2026-12-05T09:00:07Z', cost: 0, done: false },
    ])
    if (!bbb) return

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.9, 'the public-era saved total is $0.90/3')
    assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.5)
    assert.equal(st.files[pathKey(bbb)].o, Date.parse('2026-12-05T09:00:07Z'), 'the bbb cursor sits on its unfinished row, ahead of the night copy')

    const migrated = publicBranchState(st)
    moveDbFile(bbb, bbb + '.away')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'upgrade with bbb away keeps $0.90/3 through the seeded Dec 4 remainder')
    assert.equal(Object.prototype.hasOwnProperty.call(migrated.opencodeMessages ?? {}, 'night'), false, 'the absent id is not retained at upgrade')
    assert.equal(migrated.opencodeRemainder?.['2026-12-04']?.['kimi-k3']?.c, 0.3, 'Dec 4 seeded while bbb was away: its remainder carries the absent share')

    moveDbFile(bbb + '.away', bbb)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'retaining the returning id must not duplicate the remainder share: still $0.90/3')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.5)
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 2)
    const nightId = 'night'
    assert.equal(migrated.opencodeMessages?.[nightId]?.cost, 0.3, 'the below-cursor new id is retained by the reappearance pass')
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'its remainder share is consumed exactly, with no residue')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the retained returning id must be stable on replay')
  })
})

/**
 * Codex round-8 Blocking 2 geometry, both variants: aaa holds x Dec 3 $0.60 (updated Dec 5 09:00:04, the
 * newest copy), middle holds x Dec 4 $0.50 (updated 09:00:02) and nightly an unrelated Dec 4 $0.30 (updated
 * 09:00:03). The public scanner counted x from aaa (sorted first; Seen hour = the Dec 3 creation hour) plus
 * the nightly row: $0.90/2. The middle copy was never counted, so no loser debit may touch Dec 4 -- neither
 * at all-visible seeding, nor while nightly is away erasing its preserved remainder, nor on nightly return.
 */
async function round9CountedWinnerScenario(h: HomeScope, nightlyAway: boolean): Promise<void> {
  const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
    { id: 'x', at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:04Z', cost: 0.6 },
  ])
  if (!aaa) return
  const middle = await makeNamedDbRows(h.paths.opencode, 'opencode-middle.db', [
    { id: 'x', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.5 },
  ])
  if (!middle) return
  const nightly = await makeNamedDbRows(h.paths.opencode, 'opencode-nightly.db', [
    { id: 'unrelated', at: '2026-12-04T08:00:00Z', updated: '2026-12-05T09:00:03Z', cost: 0.3 },
  ])
  if (!nightly) return

  const st = emptyState()
  await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.9, 'the public-era saved total is the aaa winner plus the nightly row: $0.90/2')
  assert.equal(st.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
  assert.equal(st.days.opencode['2026-12-04']['kimi-k3'].c, 0.3)

  const migrated = publicBranchState(st)
  // The Seen evidence the public scanner saved: it counted x from aaa (Dec 3 hour) and skipped middle.
  injectCountedSeen(migrated, [
    ['x', '2026-12-03T08:00:00Z'],
    ['unrelated', '2026-12-04T08:00:00Z'],
  ])
  assert.equal('opencodeCountedSeen' in migrated, false, 'no counted-Seen field is persisted; the live seen pairs injected above carry the evidence')

  if (nightlyAway) moveDbFile(nightly, nightly + '.away')
  await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'exactly $0.90 with no loser debit against the winner-counted id')
  assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.6)
  assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].n, 1)
  assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].c, 0.3)
  assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
  if (nightlyAway) {
    assert.equal(migrated.opencodeRemainder?.['2026-12-04']?.['kimi-k3']?.c, 0.3, 'the Dec 4 remainder preserves the unrelated absent share while nightly is away')
  } else {
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'all-visible Dec 4 seeds with no loser subtraction and no negative residue')
  }
  assert.deepEqual(migrated.opencodeRemainder?.['2026-12-03'] ?? {}, {}, 'Dec 3 seeds exactly from the counted winner')
  assert.ok(!(((migrated as AgentState).opencodeDebitedIds ?? []) as unknown[]).includes('x'), 'a winner-counted id takes no loser debit')
  assert.equal('opencodeCountedSeen' in migrated, false, 'the scan persists no counted-Seen snapshot; identification above used the live seen pairs')

  await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
  assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the winner-counted result must be stable on replay')

  if (nightlyAway) {
    moveDbFile(nightly + '.away', nightly)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'nightly returning keeps exactly $0.90/2, with no residue from any debit')
    assert.equal(migrated.days.opencode['2026-12-04']['kimi-k3'].n, 1)
    assert.deepEqual(migrated.opencodeRemainder?.['2026-12-04'] ?? {}, {}, 'the Dec 4 remainder empties exactly when its row returns')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the nightly-return result must be stable on replay')
  }
}

test('round 9 Fix 2: the public-counted winner copy means the sole loser never debits (all visible)', async () => {
  await withHome(async (h) => {
    await round9CountedWinnerScenario(h, false)
  })
})

test('round 9 Fix 2: the public-counted winner copy preserves the absent unrelated remainder (nightly away, then return)', async () => {
  await withHome(async (h) => {
    await round9CountedWinnerScenario(h, true)
  })
})

test('round 9 Fix 3: two ids colliding in hash32 keep distinct ledger entries, so the second debit is not suppressed', async () => {
  await withHome(async (h) => {
    // Codex round-8 Blocking 3: these distinct ids collide under hash32('opencode:' + id).
    const id1 = 'msg_7a94a5c7e077a87ac38d1d91'
    const id2 = 'msg_45a69542b8ced3b9b45c69c4'
    assert.equal(hash32(`opencode:${id1}`), 750580486)
    assert.equal(hash32(`opencode:${id2}`), 750580486)

    // Public era, in the sequence the report describes (the current scanner standing in for 5832237):
    // aaa counts id1 on Dec 1 for $0.40; aaa goes away for a Dec 5 scan (its Seen entry expires -- this
    // simulation carries no Seen entries, so the expired-entry fallback applies at upgrade); bbb then
    // counts id2 on Dec 5 for $0.50. Public saved $0.90/2.
    const aaa = await makeNamedDbRows(h.paths.opencode, 'opencode-aaa.db', [
      { id: id1, at: '2026-12-01T08:00:00Z', cost: 0.4 },
    ])
    if (!aaa) return
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.4, 'public accounting first counts id1 from aaa on Dec 1')

    moveDbFile(aaa, aaa + '.away')
    await scanAgents(st, { now: Date.parse('2026-12-05T07:00:00Z'), roots: h.roots, kinds: ['opencode'] })
    const bbb = await makeNamedDbRows(h.paths.opencode, 'opencode-bbb.db', [
      { id: id2, at: '2026-12-05T08:00:00Z', cost: 0.5 },
    ])
    if (!bbb) return
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 0.9, 'public accounting records both charges: $0.90/2 (id1 Dec 1 $0.40 + id2 Dec 5 $0.50)')

    // Newer copies of both ids appear after public accounting (both updated Dec 5): id1 $0.60 on Dec 2 and
    // id2 $0.70 on Dec 3, in a database first seen at upgrade. aaa is restored and bbb (id2's counted copy)
    // is away at upgrade.
    moveDbFile(aaa + '.away', aaa)
    moveDbFile(bbb, bbb + '.away')
    const winner = await makeNamedDbRows(h.paths.opencode, 'opencode-winner.db', [
      { id: id1, at: '2026-12-02T08:00:00Z', updated: '2026-12-05T09:00:01Z', cost: 0.6 },
      { id: id2, at: '2026-12-03T08:00:00Z', updated: '2026-12-05T09:00:02Z', cost: 0.7 },
    ])
    if (!winner) return

    const migrated = publicBranchState(st)
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 0.9, 'the stripped public state still saves $0.90/2')
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.8, 'at upgrade: both winners plus the preserved Dec 5 $0.50 while bbb is away ($1.80/3 transient)')
    assert.equal(migrated.days.opencode['2026-12-02']['kimi-k3'].c, 0.6)
    assert.equal(migrated.days.opencode['2026-12-03']['kimi-k3'].c, 0.7)
    assert.equal(migrated.days.opencode['2026-12-01'], undefined, 'id1 debited its counted Dec 1 copy legitimately at seeding')
    assert.ok((((migrated as AgentState).opencodeDebitedIds ?? []) as unknown[]).includes(id1), 'the id1 debit is ledger-marked by its exact id string')

    // bbb returns unchanged: id2's counted Dec 5 loser copy debits its seeded day. The hash collision must
    // not suppress it -- expected $1.30/2 (the two winners only), with both id strings in the ledger.
    moveDbFile(bbb + '.away', bbb)
    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.3, 'both counted losers debit: $1.30/2, not the collision-suppressed $1.80/3')
    assert.equal(migrated.days.opencode['2026-12-05'], undefined, 'Dec 5 empties exactly once id2 debits')
    assert.deepEqual((((migrated as AgentState).opencodeDebitedIds ?? []) as unknown[]).sort(), [id1, id2].sort(), 'the ledger holds both colliding ids as distinct strings')

    await scanAgents(migrated, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(agentView(migrated, 'opencode', NOW).all.cost, 1.3, 'the collision-fix result must be stable on replay')
  })
})

test('a copied Codex transcript counts its turn once', async () => {
  await withHome(async (h) => {
    // The same session and turn written to two files: a copy, as when a transcript is duplicated.
    writeFileSync(join(h.paths.codex, 'rollout-a.jsonl'), codexTurn({ session: 's1', turn: 't1', input: 1_000_000 }))
    writeFileSync(join(h.paths.codex, 'rollout-b.jsonl'), codexTurn({ session: 's1', turn: 't1', input: 1_000_000 }))

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['codex'] })
    const v = agentView(st, 'codex', NOW)
    // 1M uncached input at gpt-6.1-terra's $1/M is $1, not $2.
    assert.equal(v.all.cost, 1, 'a copied Codex transcript must not count the same turn twice')
    assert.equal(v.all.tokens, 1_000_000)

    // A restart persists the key; a third copy discovered later must still be suppressed.
    const restored = unpackState(packState(st))
    assert.ok(restored)
    writeFileSync(join(h.paths.codex, 'rollout-c.jsonl'), codexTurn({ session: 's1', turn: 't1', input: 1_000_000 }))
    await scanAgents(restored!, { now: NOW, roots: h.roots, kinds: ['codex'] })
    assert.equal(agentView(restored!, 'codex', NOW).all.cost, 1, 'a copied turn must stay deduped after a restart')
  })
})

test('a Codex turn replayed under a new session id still counts once', async () => {
  await withHome(async (h) => {
    // A resumed session can write the same turn under a new session id. The turn id is the stable identity.
    writeFileSync(join(h.paths.codex, 'rollout-a.jsonl'), codexTurn({ session: 's1', turn: 't1', input: 1_000_000 }))
    writeFileSync(join(h.paths.codex, 'rollout-b.jsonl'), codexTurn({ session: 's2', turn: 't1', input: 1_000_000 }))

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['codex'] })
    assert.equal(
      agentView(st, 'codex', NOW).all.cost,
      1,
      'a turn replayed under a new session id must not count twice',
    )
  })
})

test('a genuinely new Codex turn in the same session is still counted', async () => {
  await withHome(async (h) => {
    // Guard against a fix that dedupes an entire session or file. t2 is a different turn and must count, even
    // though both turns share the root turn id that Codex gives independent work.
    writeFileSync(join(h.paths.codex, 'rollout-a.jsonl'), codexTurn({ session: 's1', turn: 't1', root: 'r1', input: 1_000_000 }))
    writeFileSync(join(h.paths.codex, 'rollout-b.jsonl'), codexTurn({ session: 's1', turn: 't2', root: 'r1', input: 1_000_000 }))

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['codex'] })
    assert.equal(agentView(st, 'codex', NOW).all.cost, 2)
  })
})

test('independent Codex sessions that share a root turn id are not collapsed', async () => {
  await withHome(async (h) => {
    // Parallel subagents can share root_turn_id; their own turn_id (and session) differ. Both are real usage.
    writeFileSync(join(h.paths.codex, 'rollout-a.jsonl'), codexTurn({ session: 's1', turn: 't1', root: 'r1', input: 1_000_000 }))
    writeFileSync(join(h.paths.codex, 'rollout-b.jsonl'), codexTurn({ session: 's2', turn: 't2', root: 'r1', input: 1_000_000 }))

    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['codex'] })
    assert.equal(
      agentView(st, 'codex', NOW).all.cost,
      2,
      'distinct sessions sharing a root turn id must both count',
    )
  })
})

const claudeEvent = (t: number): UsageEvent => ({
  t,
  date: new Date(t).toISOString().slice(0, 10),
  model: 'claude-sonnet-5-5',
  tokens: { input: 1_000_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 },
  key: null,
})

test('a long Claude history keeps old totals but tracks only the recent window', () => {
  const st = emptyState()
  const recentSince = NOW - RECENT_WINDOW_MS
  const old = claudeEvent(NOW - 10 * DAY)
  const recent = claudeEvent(NOW - 60_000)

  // A 120-day first scan passes this cutoff for every event; an old event must still reach its day/model totals.
  addEvent(st, 'claude', old, { recentSince })
  addEvent(st, 'claude', recent, { recentSince })

  assert.equal(st.days.claude[old.date]['claude-sonnet-5-5'].input, 1_000_000, 'the old day must be kept')
  assert.equal(st.recent.length, 1, 'only the in-window minute belongs in the 5-hour window data')
  const v = agentView(st, 'claude', NOW)
  assert.equal(v.all.cost, 4, 'both old and recent tokens count in the all-time total')
  assert.equal(claudeWindow(st.recent, NOW).cost, 2, 'the old event is not in the current 5-hour window')
})

test('the scanner passes the recent cutoff while keeping old Claude totals', async () => {
  await withHome(async (h) => {
    const file = join(h.paths.claude, 's1.jsonl')
    writeFileSync(file, JSON.stringify(claudeLine({ id: 'old', at: NOW - 10 * DAY, input: 1_000_000 })) + '\n' + JSON.stringify(claudeLine({ id: 'recent', at: NOW - 60_000, input: 1_000_000 })) + '\n')

    const st = emptyState()
    let beforePrune = -1
    await scanAgents(st, {
      now: NOW,
      roots: h.roots,
      kinds: ['claude'],
      // scanAgents calls this before prune; a first scan without the cutoff would already hold both minutes here.
      onProgress: () => { beforePrune = st.recent.length },
    })

    assert.equal(beforePrune, 1, 'the intermediate window must not hold the old minute')
    assert.equal(agentView(st, 'claude', NOW).all.cost, 4, 'the old event still counts in the day/model totals')
    assert.ok(!JSON.stringify(st).includes('SECRET TEXT'))
  })
})

// ---- Replay-twice guards for the dedupe refactor ----
// Every readable harness must count a file once: the first scan, a second scan of the unchanged files, and a
// replay after the cursors are dropped (a lost or older state) all leave the retained day/model totals identical.
// The hashes (state.seen) are what must suppress the replay; the cursors alone are not trusted.

/** The retained day/model totals of one agent: the value a replay must leave unchanged. */
const dayTotals = (state: AgentState, kind: AgentKind): string => JSON.stringify(state.days[kind])

/** Drops one agent's file cursors so the next scan re-reads every file from the start; `state.seen` is kept. */
function resetCursors(state: AgentState, kind: AgentKind): number {
  let dropped = 0
  for (const [key, f] of Object.entries(state.files)) if (f.k === kind) { delete state.files[key]; dropped++ }
  return dropped
}

/** Scan, scan again, then replay everything once more with the cursors dropped. The totals must not move. */
async function assertReplayIsIdempotent(roots: Roots, kind: AgentKind, expectedFiles: number): Promise<void> {
  const st = emptyState()
  await scanAgents(st, { now: NOW, roots, kinds: [kind] })
  const first = dayTotals(st, kind)
  assert.notEqual(first, '{}', 'the fixture must count something on the first scan')

  await scanAgents(st, { now: NOW, roots, kinds: [kind] })
  assert.equal(dayTotals(st, kind), first, 'a second scan of unchanged files must not count anything twice')

  // A worker restart persists the hashes; the cursors are then dropped, as an older state or a repair would.
  const restored = unpackState(packState(st))
  assert.ok(restored)
  assert.equal(resetCursors(restored!, kind), expectedFiles, 'every bookmark of the kind must be dropped for the replay')
  await scanAgents(restored!, { now: NOW, roots, kinds: [kind] })
  assert.equal(dayTotals(restored!, kind), first, 're-reading every line from the start must not count it again')
}

test('Claude: a replay of the same transcript leaves the day totals unchanged, even after a forced cursor reset', async () => {
  await withHome(async (h) => {
    writeFileSync(join(h.paths.claude, 's1.jsonl'), JSON.stringify(claudeLine({ id: 'm1', at: '2026-12-05T08:00:00Z', input: 1_000_000 })) + '\n' + JSON.stringify(claudeLine({ id: 'm2', at: '2026-12-05T09:00:00Z', input: 1_000_000 })) + '\n')
    await assertReplayIsIdempotent(h.roots, 'claude', 1)
  })
})

test('Seen snapshots retain only recent hashes without mutating their input', () => {
  const hour = 3_600_000
  const input = [1, Math.floor(NOW / hour) - 73, 2, Math.floor(NOW / hour)]
  const original = input.slice()
  const seen = new Seen(input, NOW)
  assert.equal(seen.has(3, NOW - 100 * hour), false)
  assert.equal(seen.has(4, NOW), false)
  assert.deepEqual(input, original)
  assert.deepEqual(seen.snapshot, [2, Math.floor(NOW / hour), 4, Math.floor(NOW / hour)])
  assert.equal(seen.has(3, NOW - 100 * hour), true)
  const restarted = new Seen(seen.snapshot, NOW + 73 * hour)
  assert.deepEqual(restarted.snapshot, [])
})

test('Claude progress checkpoints keep dedupe hashes across copied transcripts and repeated restarts', async () => {
  let uninterrupted: string | undefined
  await withHome(async (h) => {
    writeFileSync(join(h.paths.claude, 'a.jsonl'), JSON.stringify(claudeLine({ id: 'same', at: '2026-12-05T08:00:00Z', input: 1_000_000 })) + '\n')
    writeFileSync(join(h.paths.claude, 'b.jsonl'), JSON.stringify(claudeLine({ id: 'same', at: '2026-12-05T08:00:00Z', input: 1_000_000 })) + '\n' + JSON.stringify(claudeLine({ id: 'new-1', at: '2026-12-05T09:00:00Z', input: 1_000_000 })) + '\n')
    writeFileSync(join(h.paths.claude, 'c.jsonl'), JSON.stringify(claudeLine({ id: 'new-1', at: '2026-12-05T09:00:00Z', input: 1_000_000 })) + '\n' + JSON.stringify(claudeLine({ id: 'new-2', at: '2026-12-05T10:00:00Z', input: 1_000_000 })) + '\n')
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['claude'] })
    uninterrupted = JSON.stringify({ spend: agentView(st, 'claude', NOW).all, day: st.days.claude['2026-12-05'] })
    assert.equal(agentView(st, 'claude', NOW).all.cost, 6)
    assert.equal(st.days.claude['2026-12-05']['claude-sonnet-5-5'].n, 3)
  })

  await withHome(async (h) => {
    const first = join(h.paths.claude, 'a.jsonl')
    writeFileSync(first, JSON.stringify(claudeLine({ id: 'same', at: '2026-12-05T08:00:00Z', input: 1_000_000 })) + '\n')
    const st = emptyState()
    const saved: { checkpoint: AgentState | null } = { checkpoint: null }
    await scanAgents(st, {
      now: NOW,
      roots: h.roots,
      kinds: ['claude'],
      onProgress: () => {
        // report(true) calls this after the aggregate and cursor are committed, before scan-end finalization.
        if (!saved.checkpoint && st.days.claude['2026-12-05']?.['claude-sonnet-5-5']?.n) saved.checkpoint = unpackState(packState(st))
      },
    })
    assert.ok(saved.checkpoint, 'the synthetic checkpoint must capture the counted message before normal finalization')
    const checkpoint = saved.checkpoint!

    const copied = join(h.paths.claude, 'b.jsonl')
    writeFileSync(copied, JSON.stringify(claudeLine({ id: 'same', at: '2026-12-05T08:00:00Z', input: 1_000_000 })) + '\n')
    await scanAgents(checkpoint, { now: NOW, roots: h.roots, kinds: ['claude'] })
    assert.equal(agentView(checkpoint, 'claude', NOW).all.cost, 2, 'the original copied-message fixture stays at $2 after restart')
    assert.equal(checkpoint.days.claude['2026-12-05']['claude-sonnet-5-5'].n, 1)

    writeFileSync(copied, JSON.stringify(claudeLine({ id: 'same', at: '2026-12-05T08:00:00Z', input: 1_000_000 })) + '\n' + JSON.stringify(claudeLine({ id: 'new-1', at: '2026-12-05T09:00:00Z', input: 1_000_000 })) + '\n')
    const secondSaved: { checkpoint: AgentState | null } = { checkpoint: null }
    await scanAgents(checkpoint, {
      now: NOW,
      roots: h.roots,
      kinds: ['claude'],
      onProgress: () => {
        if (checkpoint.days.claude['2026-12-05']?.['claude-sonnet-5-5']?.n === 2) secondSaved.checkpoint = unpackState(packState(checkpoint))
      },
    })
    assert.equal(agentView(checkpoint, 'claude', NOW).all.cost, 4, 'the copied message is skipped and the new message counts once')
    assert.equal(checkpoint.days.claude['2026-12-05']['claude-sonnet-5-5'].n, 2)
    assert.ok(secondSaved.checkpoint, 'the second restart must use a checkpoint before scan completion')
    const secondCheckpoint = secondSaved.checkpoint!

    writeFileSync(join(h.paths.claude, 'c.jsonl'), JSON.stringify(claudeLine({ id: 'new-1', at: '2026-12-05T09:00:00Z', input: 1_000_000 })) + '\n' + JSON.stringify(claudeLine({ id: 'new-2', at: '2026-12-05T10:00:00Z', input: 1_000_000 })) + '\n')
    await scanAgents(secondCheckpoint, { now: NOW, roots: h.roots, kinds: ['claude'] })
    assert.equal(JSON.stringify({ spend: agentView(secondCheckpoint, 'claude', NOW).all, day: secondCheckpoint.days.claude['2026-12-05'] }), uninterrupted)
    assert.equal(agentView(secondCheckpoint, 'claude', NOW).all.cost, 6)
    assert.equal(secondCheckpoint.days.claude['2026-12-05']['claude-sonnet-5-5'].n, 3)
  })
})

test('a disabled Claude agent cannot be restored from an in-flight progress checkpoint', async () => {
  await withHome(async (h) => {
    writeFileSync(join(h.paths.claude, 's1.jsonl'), JSON.stringify(claudeLine({ id: 'off', at: '2026-12-05T08:00:00Z', input: 1_000_000 })) + '\n')
    const st = emptyState()
    const saved: { checkpoint: AgentState | null } = { checkpoint: null }
    await scanAgents(st, {
      now: NOW,
      roots: h.roots,
      kinds: ['claude'],
      onProgress: () => {
        if (!saved.checkpoint && st.days.claude['2026-12-05']?.['claude-sonnet-5-5']?.n) {
          forgetAgent(st, 'claude')
          saved.checkpoint = unpackState(packState(st))
        }
      },
    })
    assert.ok(saved.checkpoint)
    const checkpoint = saved.checkpoint!
    assert.deepEqual(checkpoint.days.claude, {})
    assert.equal(Object.values(checkpoint.files).some((file) => file.k === 'claude'), false)
  })
})

test('Codex: a copied transcript replayed again leaves the day totals unchanged, even after a forced cursor reset', async () => {
  await withHome(async (h) => {
    // The same session and turn in two files: a copy, as when a transcript is duplicated.
    writeFileSync(join(h.paths.codex, 'rollout-a.jsonl'), codexTurn({ session: 's1', turn: 't1', input: 1_000_000 }))
    writeFileSync(join(h.paths.codex, 'rollout-b.jsonl'), codexTurn({ session: 's1', turn: 't1', input: 1_000_000 }))
    await assertReplayIsIdempotent(h.roots, 'codex', 2)
  })
})

/** The OMP and Pi folders are separate roots of the same session format; each harness dedupes its own copy. */
function piFixture(home: HomePaths, kind: 'omp' | 'pi', at: string): void {
  const dir = kind === 'omp' ? home.omp : home.pi
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 's.jsonl'),
    piLine({ id: 'm1', at, provider: 'openai', model: 'gpt-5.6-terra', input: 1000, output: 100, cost: 0.25 }) +
      piLine({ id: 'm2', at, provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash', input: 2000, output: 200, cost: 0.05 }) +
      piLine({ id: 'm1', at, provider: 'openai', model: 'gpt-5.6-terra', input: 1000, output: 100, cost: 0.25 }),
  )
}

test('OMP and Pi: a replay of the same sessions leaves each harness day totals unchanged, even after a forced cursor reset', async () => {
  await withHome(async (h) => {
    piFixture(h.paths, 'omp', '2026-12-05T08:00:00Z')
    piFixture(h.paths, 'pi', '2026-12-05T08:00:00Z')
    for (const kind of ['omp', 'pi'] as const) {
      await assertReplayIsIdempotent(h.roots, kind, 1)
      // A repeated line inside one file must count once, and the recorded cost is what was written down.
      const st = emptyState()
      await scanAgents(st, { now: NOW, roots: h.roots, kinds: [kind] })
      assert.equal(agentView(st, kind, NOW).today.cost, 0.3)
      assert.equal(agentView(st, kind, NOW).today.tokens, 1100 + 2200)
      assert.ok(!JSON.stringify(st).includes('SECRET TEXT'))
    }
  })
})

test('Antigravity: a replay of the same conversation leaves the day totals unchanged, even after a forced cursor reset', async () => {
  await withHome(async (h) => {
    const db = await makeAntigravityDb(h.paths.antigravity, [
      { at: '2026-12-05T08:00:00Z', response: 'r1', input: 1000, output: 100 },
      { at: '2026-12-05T08:00:00Z', response: 'r2', input: 2000, output: 200 },
    ])
    if (!db) return

    await assertReplayIsIdempotent(h.roots, 'antigravity', 1)
    const st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['antigravity'] })
    assert.equal(agentView(st, 'antigravity', NOW).today.tokens, 1100 + 2200)
    assert.ok(!JSON.stringify(st).includes('SECRET TEXT'))
  })
})

// ---- OpenCode retained-message compaction (issue 19) ----
// NOW is 2026-12-05, so the 30-day compaction cutoff is 2026-11-05: entries before it on seeded days fold
// into their day's remainder; the cutoff day itself and unseeded days keep their entries.

test('compaction folds aged seeded-day messages into the remainder without moving any total', async () => {
  await withHome(async (h) => {
    mkdirSync(h.paths.opencode, { recursive: true })
    const st = emptyState()
    st.opencodeMessages = {
      'old-1': { date: '2026-10-20', model: 'kimi-k3', tokens: { input: 1000, cacheRead: 500, cacheWrite5m: 10, cacheWrite1h: 20, output: 120 }, cost: 0.4, via: true, updated: 1, finished: true },
      'old-2': { date: '2026-10-20', model: 'kimi-k3', tokens: { input: 2000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 80 }, cost: 0.6, via: false, updated: 2, finished: true },
      'old-3': { date: '2026-10-20', model: 'other-model', tokens: { input: 100, cacheRead: 10, cacheWrite5m: 1, cacheWrite1h: 2, output: 30 }, cost: 0.1, via: true, updated: 3, finished: true },
      'edge-1': { date: '2026-11-05', model: 'kimi-k3', tokens: { input: 10, cacheRead: 10, cacheWrite5m: 10, cacheWrite1h: 10, output: 10 }, cost: 0.01, via: false, updated: 4, finished: true },
      'new-1': { date: '2026-12-04', model: 'kimi-k3', tokens: { input: 50, cacheRead: 50, cacheWrite5m: 0, cacheWrite1h: 0, output: 50 }, cost: 0.9, via: false, updated: 5, finished: true },
      'unseeded-1': { date: '2026-10-21', model: 'kimi-k3', tokens: { input: 70, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 70 }, cost: 0.2, via: false, updated: 6, finished: true },
    }
    // Seeded days carry the pre-retention remainder; 2026-10-21 deliberately has no remainder key.
    st.opencodeRemainder = {
      '2026-10-20': {
        'kimi-k3': { input: 5, cacheRead: 5, cacheWrite5m: 5, cacheWrite1h: 5, output: 5, n: 7, c: 0.05, v: 0.02 },
        'other-model': { input: 1, cacheRead: 2, cacheWrite5m: 3, cacheWrite1h: 4, output: 6, n: 2, c: 0.02, v: 0.02 },
      },
      '2026-11-05': { 'kimi-k3': { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0, c: 0, v: 0 } },
      '2026-12-04': {},
    }
    // Day aggregates are exactly retained-plus-remainder, as a rebuild would leave them.
    st.days.opencode = {
      '2026-10-20': {
        'kimi-k3': { input: 3005, cacheRead: 505, cacheWrite5m: 15, cacheWrite1h: 25, output: 205, n: 9, c: 1.05, v: 0.42 },
        'other-model': { input: 101, cacheRead: 12, cacheWrite5m: 4, cacheWrite1h: 6, output: 36, n: 3, c: 0.12, v: 0.12 },
      },
      '2026-11-05': { 'kimi-k3': { input: 10, cacheRead: 10, cacheWrite5m: 10, cacheWrite1h: 10, output: 10, n: 1, c: 0.01 } },
      '2026-12-04': { 'kimi-k3': { input: 50, cacheRead: 50, cacheWrite5m: 0, cacheWrite1h: 0, output: 50, n: 1, c: 0.9 } },
    }
    const before = agentView(st, 'opencode', NOW).all

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })

    assert.deepEqual(Object.keys(st.opencodeMessages!).sort(), ['edge-1', 'new-1', 'unseeded-1'], 'only the cutoff-day, recent and unseeded-day entries stay retained')
    assert.deepEqual(st.opencodeRemainder!['2026-10-20']['kimi-k3'], { input: 3005, cacheRead: 505, cacheWrite5m: 15, cacheWrite1h: 25, output: 205, n: 9, c: 1.05, v: 0.42 }, 'the folded kimi-k3 amounts land exactly on the seeded remainder')
    assert.deepEqual(st.opencodeRemainder!['2026-10-20']['other-model'], { input: 101, cacheRead: 12, cacheWrite5m: 4, cacheWrite1h: 6, output: 36, n: 3, c: 0.12, v: 0.12 }, 'the folded other-model amounts land on their own bucket')
    assert.equal(st.opencodeRemainder!['2026-10-21'], undefined, 'compaction never creates a remainder key for an unseeded day')
    assert.deepEqual(st.opencodeDebitedIds, ['old-1', 'old-2', 'old-3'], 'each folded id is ledger-marked exactly once')
    assert.deepEqual(agentView(st, 'opencode', NOW).all, before, 'compaction preserves the view totals')

    // A second scan is idempotent: folded entries are gone, so nothing folds -- or is marked -- twice.
    const remainderAfterFirst = JSON.stringify(st.opencodeRemainder)
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(JSON.stringify(st.opencodeRemainder), remainderAfterFirst, 'a second compaction pass folds nothing again')
    assert.deepEqual(st.opencodeDebitedIds, ['old-1', 'old-2', 'old-3'], 'the ledger does not grow on the second pass')
    assert.deepEqual(agentView(st, 'opencode', NOW).all, before, 'the totals are still unchanged after the second pass')
  })
})

test('compacting 30,000 aged retained messages brings the packed state back under the storage quota', async () => {
  await withHome(async (h) => {
    mkdirSync(h.paths.opencode, { recursive: true })
    const st = emptyState()
    st.opencodeMessages = {}
    st.opencodeRemainder = {}
    st.opencodeDebitedIds = []
    // 30,000 retained messages over 200 seeded days, every day older than the 30-day cutoff, with
    // realistic fields (~200 bytes of JSON per entry, so the pre-compaction pack clearly exceeds the
    // 5,242,880-byte Orca storage quota). Post-compaction bound asserted below: under 2 MiB -- the
    // remainders are one row per day/model and the ledger keeps one id string per compacted message.
    for (let daysAgo = 31; daysAgo < 231; daysAgo++) {
      const date = new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10)
      st.opencodeRemainder[date] = { 'kimi-k3': { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0, c: 0, v: 0 } }
      for (let i = 0; i < 150; i++) {
        st.opencodeMessages[`msg_${daysAgo}-${i}-aaaaaaaaaaaaaaaaaaaa`] = {
          date, model: 'kimi-k3',
          tokens: { input: 1234, cacheRead: 567, cacheWrite5m: 0, cacheWrite1h: 0, output: 890 },
          cost: 0.0123, via: false, updated: NOW - daysAgo * DAY, finished: true,
        }
      }
    }

    const before = packState(st).join('').length
    assert.ok(before > 5_242_880, `the pre-compaction pack exceeds the storage quota (got ${before})`)

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })

    const after = packState(st).join('').length
    assert.deepEqual(st.opencodeMessages, {}, 'every aged seeded-day entry folded')
    assert.equal(st.opencodeDebitedIds!.length, 30_000, 'every folded id is in the ledger')
    assert.equal(st.opencodeRemainder![new Date(NOW - 31 * DAY).toISOString().slice(0, 10)]['kimi-k3'].n, 150, 'one day folds to one remainder row')
    assert.equal(st.opencodeRemainder![new Date(NOW - 31 * DAY).toISOString().slice(0, 10)]['kimi-k3'].input, 150 * 1234)
    assert.ok(after < 5_242_880, `the post-compaction pack fits the storage quota (got ${after})`)
    assert.ok(after < 2 * 1024 * 1024, `the post-compaction pack is under 2 MiB (got ${after})`)
  })
})

// ---- OpenCode retained-message count cap (T03) ----
// The 30-day age cutoff alone bounds nothing when a burst history lands inside the window (the reported
// case: ~18,450 retained messages all dated within the last 12 days, still over the 5 MiB quota after the
// age compaction shipped). Seeded-day entries must therefore also fold oldest-first down to 4,000.

test('compaction caps recent seeded-day messages at 4000, folding the oldest first (T3 recent-burst cap)', async () => {
  await withHome(async (h) => {
    mkdirSync(h.paths.opencode, { recursive: true })
    const st = emptyState()
    st.opencodeMessages = {}
    st.opencodeRemainder = {}
    st.opencodeDebitedIds = []
    st.days.opencode = {}
    // 12,000 retained messages over the 10 seeded days ending at NOW (2026-11-26..2026-12-05), 1,200 per
    // day -- every one inside the 30-day age window, so only the count cap can fold any of them. `updated`
    // rises with the per-day index, so the expected survivors are the newest messages overall.
    for (let daysAgo = 9; daysAgo >= 0; daysAgo--) {
      const date = new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10)
      st.opencodeRemainder[date] = { 'kimi-k3': { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0, c: 0, v: 0 } }
      st.days.opencode[date] = {
        'kimi-k3': { input: 1200 * 1234, cacheRead: 1200 * 567, cacheWrite5m: 0, cacheWrite1h: 0, output: 1200 * 890, n: 1200, c: 14.76, v: 0 },
      }
      for (let i = 0; i < 1200; i++) {
        st.opencodeMessages[`msg_${daysAgo}-${i}-aaaaaaaaaaaaaaaaaaaa`] = {
          date, model: 'kimi-k3',
          tokens: { input: 1234, cacheRead: 567, cacheWrite5m: 0, cacheWrite1h: 0, output: 890 },
          cost: 0.0123, via: false, updated: NOW - daysAgo * DAY + i * 1000, finished: true,
        }
      }
    }
    assert.equal(Object.keys(st.opencodeMessages).length, 12_000, 'the fixture starts with 12,000 recent seeded-day messages')
    const beforePack = packState(st).join('').length
    const before = agentView(st, 'opencode', NOW).all

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })

    // Exactly the cap survives: no unseeded-day entries in this fixture, so the retained count is exact.
    assert.equal(Object.keys(st.opencodeMessages!).length, 4000, 'the count cap keeps exactly 4000 seeded-day entries')
    const retainedByDate = new Map<string, number>()
    for (const m of Object.values(st.opencodeMessages!)) retainedByDate.set(m.date, (retainedByDate.get(m.date) ?? 0) + 1)
    assert.equal(retainedByDate.get('2026-11-26'), undefined, 'the oldest day folds in full')
    assert.equal(retainedByDate.get('2026-12-02'), 400, 'the boundary day keeps only its newest 400')
    assert.equal(retainedByDate.get('2026-12-03'), 1200)
    assert.equal(retainedByDate.get('2026-12-04'), 1200)
    assert.equal(retainedByDate.get('2026-12-05'), 1200)
    // The folded 8,000 land in the remainders exactly: full days fold whole, the boundary day folds its
    // oldest 800, and the newest three days' remainders are untouched.
    assert.deepEqual(st.opencodeRemainder!['2026-11-26']['kimi-k3'], { input: 1200 * 1234, cacheRead: 1200 * 567, cacheWrite5m: 0, cacheWrite1h: 0, output: 1200 * 890, n: 1200, c: 14.76, v: 0 }, 'the oldest day folds to one remainder row')
    assert.deepEqual(st.opencodeRemainder!['2026-12-02']['kimi-k3'], { input: 800 * 1234, cacheRead: 800 * 567, cacheWrite5m: 0, cacheWrite1h: 0, output: 800 * 890, n: 800, c: 9.84, v: 0 }, 'the boundary day folds exactly its oldest 800')
    assert.deepEqual(st.opencodeRemainder!['2026-12-05']['kimi-k3'], { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0, c: 0, v: 0 }, 'the newest day folds nothing')
    // Ledger: every folded id exactly once, oldest first, and no survivor is marked.
    assert.equal(st.opencodeDebitedIds!.length, 8000, 'every count-folded id is in the ledger')
    assert.equal(new Set(st.opencodeDebitedIds).size, 8000, 'no id is ledger-marked twice')
    assert.equal(st.opencodeDebitedIds![0], 'msg_9-0-aaaaaaaaaaaaaaaaaaaa', 'the fold starts at the oldest message')
    assert.equal(st.opencodeDebitedIds![7999], 'msg_3-799-aaaaaaaaaaaaaaaaaaaa', 'the fold stops at the boundary day\'s 800th message')
    assert.ok(!st.opencodeDebitedIds!.includes('msg_3-800-aaaaaaaaaaaaaaaaaaaa'), 'the first survivor is not ledger-marked')
    assert.ok(!st.opencodeDebitedIds!.includes('msg_0-1199-aaaaaaaaaaaaaaaaaaaa'), 'the newest message is not ledger-marked')
    // Totals and size: the view does not move, and the pack is back under both bounds.
    assert.deepEqual(agentView(st, 'opencode', NOW).all, before, 'count compaction preserves the view totals')
    const afterPack = packState(st).join('').length
    assert.ok(afterPack < beforePack, `the post-compaction pack shrinks (got ${afterPack} from ${beforePack})`)
    assert.ok(afterPack < 5_242_880, `the post-compaction pack fits the storage quota (got ${afterPack})`)
    assert.ok(afterPack < 2 * 1024 * 1024, `the post-compaction pack is under 2 MiB (got ${afterPack})`)

    // A second scan is idempotent: the count is at the cap and nothing is aged, so nothing folds again.
    const remainderAfterFirst = JSON.stringify(st.opencodeRemainder)
    const ledgerAfterFirst = [...st.opencodeDebitedIds!]
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(Object.keys(st.opencodeMessages!).length, 4000, 'the second scan keeps the same 4000 entries')
    assert.equal(JSON.stringify(st.opencodeRemainder), remainderAfterFirst, 'the second scan folds nothing again')
    assert.deepEqual(st.opencodeDebitedIds, ledgerAfterFirst, 'the ledger does not grow on the second scan')
    assert.deepEqual(agentView(st, 'opencode', NOW).all, before, 'the totals are still unchanged after the second scan')
  })
})

test('compaction count boundary: 4000 recent seeded entries fold none, the 4001st folds exactly the oldest (T4)', async () => {
  const st = emptyState()
  st.opencodeMessages = {}
  st.opencodeRemainder = {
    '2026-12-03': {},
    '2026-12-04': { 'kimi-k3': { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0, c: 0, v: 0 } },
  }
  st.opencodeDebitedIds = []
  for (let i = 0; i < 4000; i++) {
    st.opencodeMessages[`m-${i}`] = {
      date: '2026-12-04', model: 'kimi-k3',
      tokens: { input: 10, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 10 },
      cost: 0.01, via: false, updated: 1000 + i, finished: true,
    }
  }
  // Unseeded-day entries (no remainder key for 2026-12-01) neither fold nor count toward the cap.
  for (let i = 0; i < 3; i++) {
    st.opencodeMessages[`m-unseeded-${i}`] = {
      date: '2026-12-01', model: 'kimi-k3',
      tokens: { input: 5, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 5 },
      cost: 0.05, via: false, updated: 10 + i, finished: true,
    }
  }
  const remainderBefore = JSON.stringify(st.opencodeRemainder)

  compactOpencodeMessages(st, NOW)
  assert.equal(Object.keys(st.opencodeMessages).length, 4003, 'exactly at the seeded cap, nothing folds (unseeded entries never count)')
  assert.equal(JSON.stringify(st.opencodeRemainder), remainderBefore, 'exactly at the cap, the remainders are untouched')
  assert.deepEqual(st.opencodeDebitedIds, [], 'exactly at the cap, the ledger stays empty')

  // One more entry, older than all of them by (date, updated): it alone must fold.
  st.opencodeMessages['m-oldest'] = {
    date: '2026-12-03', model: 'kimi-k3',
    tokens: { input: 111, cacheRead: 22, cacheWrite5m: 3, cacheWrite1h: 4, output: 33 },
    cost: 0.11, via: true, updated: 1, finished: true,
  }
  compactOpencodeMessages(st, NOW)
  assert.equal(Object.keys(st.opencodeMessages).length, 4003, 'one seeded entry over the cap folds back down to exactly the cap (plus the 3 unseeded)')
  assert.deepEqual(st.opencodeDebitedIds, ['m-oldest'], 'exactly the oldest entry is ledger-marked')
  assert.ok(st.opencodeMessages['m-unseeded-0'], 'unseeded-day entries survive a count fold')
  assert.deepEqual(st.opencodeRemainder['2026-12-03']['kimi-k3'], { input: 111, cacheRead: 22, cacheWrite5m: 3, cacheWrite1h: 4, output: 33, n: 1, c: 0.11, v: 0.11 }, 'exactly the oldest entry\'s amount lands in its day remainder')
  assert.deepEqual(st.opencodeRemainder['2026-12-04']['kimi-k3'], { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0, c: 0, v: 0 }, 'no other day remainder moves')
  assert.ok(st.opencodeMessages['m-0'], 'the next-oldest entry survives')
})

test('folded identity storage accounts for varied token counts and costs', () => {
  const st = emptyState()
  const date = new Date(NOW - 31 * DAY).toISOString().slice(0, 10)
  st.opencodeRemainder = { [date]: {} }
  for (let i = 0; i < 30_000; i++) {
    st.opencodeMessages![`varied-${i.toString().padStart(5, '0')}`] = {
      date, model: 'kimi-k3',
      tokens: { input: 100 + i, cacheRead: i % 37, cacheWrite5m: i % 13, cacheWrite1h: i % 7, output: i % 101 },
      cost: (i + 1) / 100_000, via: i % 2 === 0, updated: i, finished: true,
    }
  }
  compactOpencodeMessages(st, NOW)
  assert.equal(Object.keys(st.opencodeMessages!).length, 0)
  assert.equal(st.opencodeDebitedIds!.length, 30_000)
  assert.equal(st.opencodeFoldedMessages!.length, 30_000)
  assert.equal(st.opencodeFoldedRows!.length, 30_000, 'varied contributions require a distinct row per id')
  assert.equal(st.opencodeRemainder![date]['kimi-k3'].n, 30_000)
  const bytes = packState(st).join('').length
  assert.ok(bytes < 5_242_880, `varied 30,000-row history fits the storage quota (${bytes} bytes)`)
  console.log(`OpenCode 30,000 varied folded identities: ${bytes} serialized bytes including ids and debit ledger`)
})

test('a folded id keeps its winner across stale copies and replaces it on a newer finished copy', async () => {
  await withHome(async (h) => {
    const at = Date.parse('2026-10-30T08:00:00Z')
    const db = await makeOpenCodeDb(h.paths.opencode, [{ id: 'copied', at, updated: at + 2000, cost: 0.04, input: 1000, provider: 'openrouter' }])
    if (!db) return
    db.close()
    const nightly = await makeNightlyDbRows(h.paths.opencode, [{ id: 'copied', at, updated: at + 1000, cost: 0.09, input: 2000, provider: 'openrouter' }])
    if (!nightly) return
    let st = emptyState()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(st.days.opencode['2026-10-30']['kimi-k3'].c, 0.04)
    assert.equal(st.days.opencode['2026-10-30']['kimi-k3'].n, 1)
    assert.deepEqual(Object.keys(st.opencodeMessages ?? {}), [])
    assert.deepEqual(st.opencodeDebitedIds, ['copied'])
    moveDbFile(join(h.paths.opencode, 'opencode.db'), join(h.paths.opencode, 'opencode.db.away'))
    st = unpackState(packState(st))!
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(st.days.opencode['2026-10-30']['kimi-k3'].c, 0.04, 'the stale copy does not replace a folded winner')
    moveDbFile(join(h.paths.opencode, 'opencode.db.away'), join(h.paths.opencode, 'opencode.db'))
    const newer = await openSqlite(nightly)
    if (!newer) return
    newer.prepare("UPDATE session_message SET time_updated = ?, data = json_set(data, '$.cost', 0.07, '$.tokens.input', 3000) WHERE id = 'copied'").run(at + 5000)
    newer.close()
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    const day = st.days.opencode['2026-10-30']['kimi-k3']
    assert.equal(day.c, 0.07)
    assert.equal(day.v, 0.07)
    assert.equal(day.n, 1)
    assert.equal(day.input, 3000)
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    assert.equal(st.days.opencode['2026-10-30']['kimi-k3'].c, 0.07, 'the newer copy remains idempotent')
    for (let i = 0; i < 5; i++) {
      const update = await openSqlite(nightly)
      if (!update) return
      update.prepare("UPDATE session_message SET time_updated = ?, data = json_set(data, '$.cost', ?, '$.tokens.input', ?) WHERE id = 'copied'").run(at + 6000 + i, 0.08 + i * 0.01, 3100 + i)
      update.close()
      await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
      assert.equal(st.days.opencode['2026-10-30']['kimi-k3'].n, 1)
      assert.equal(st.days.opencode['2026-10-30']['kimi-k3'].input, 3100 + i)
      assert.equal(st.opencodeFoldedRows?.length, 1, 'replaced folded rows do not accumulate')
      assert.equal(st.opencodeDebitedIds?.length, 1, 'one id retains one ledger slot')
    }
  })
})

test('a new OpenCode id adds to a compacted day while folded and unchanged ids stay idempotent', async () => {
  await withHome(async (h) => {
    const start = Date.parse('2026-12-05T00:00:00Z')
    const rows: Parameters<typeof makeOpenCodeDb>[1] = Array.from({ length: 4001 }, (_, i) => ({
      id: `history-${i}`, at: start + i * 1000, cost: 0.01, provider: 'openrouter',
    }))
    const db = await makeOpenCodeDb(h.paths.opencode, rows)
    if (!db) return
    db.close()
    let state = emptyState()
    const reference = new Map<string, { cost: number; input: number }>(rows.map((row) => [row.id, { cost: row.cost, input: 1000 }]))
    const check = (count: number, cost: number, actual = state) => {
      assert.equal(reference.size, count)
      assert.equal(Math.round([...reference.values()].reduce((sum, row) => sum + row.cost, 0) * 100) / 100, cost)
      const day = actual.days.opencode['2026-12-05']['kimi-k3']
      assert.equal(day.n, reference.size)
      assert.equal(day.input, [...reference.values()].reduce((sum, row) => sum + row.input, 0))
      assert.equal(day.cacheRead, reference.size * 500)
      assert.equal(day.output, reference.size * 120)
      assert.equal(day.c, cost)
      assert.equal(day.v, cost)
      assert.equal(agentView(actual, 'opencode', NOW).all.cost, cost)
      assert.equal(agentView(actual, 'opencode', NOW).all.via, cost)
    }
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4001, 40.01)
    assert.equal(Object.keys(state.opencodeMessages ?? {}).length, 4000)
    const oldCompacted = unpackState(packState(state))!
    delete oldCompacted.opencodeFoldedRows
    delete oldCompacted.opencodeFoldedMessages
    const changed = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!changed) return
    const oldest = changed.prepare("SELECT session_id, type, seq, time_created, time_updated, data FROM session_message WHERE id = 'history-0'").get() as { session_id: string; type: string; seq: number; time_created: number; time_updated: number; data: string }
    changed.prepare("DELETE FROM session_message WHERE id = 'history-0'").run()
    changed.prepare("INSERT INTO session_message SELECT ?, session_id, type, seq + 5000, time_created + 5000000, time_updated + 5000000, data FROM session_message WHERE id = 'history-1'").run('new-same-cost')
    changed.close()
    reference.set('new-same-cost', { cost: 0.01, input: 1000 })
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4002, 40.02)
    await scanAgents(oldCompacted, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4002, 40.02, oldCompacted)
    await scanAgents(oldCompacted, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4002, 40.02, oldCompacted)
    const repeatStarted = Date.now()
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4002, 40.02)
    console.log(`OpenCode 4,001-row history: serialized ${packState(state).join('').length} bytes including ids and debit ledger; unchanged repeat ${Date.now() - repeatStarted} ms`)
    state = unpackState(packState(state))!
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4002, 40.02)
    const changedAgain = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!changedAgain) return
    changedAgain.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('history-0', oldest.session_id, oldest.type, oldest.seq, oldest.time_created, oldest.time_updated, oldest.data)
    changedAgain.prepare("INSERT INTO session_message SELECT ?, session_id, type, seq + 6000, time_created + 6000000, time_updated + 6000000, json_set(data, '$.cost', 0.07, '$.tokens.input', 1800) FROM session_message WHERE id = 'history-1'").run('new-different-cost')
    changedAgain.close()
    reference.set('new-different-cost', { cost: 0.07, input: 1800 })
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4003, 40.09)
    await scanAgents(oldCompacted, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4003, 40.09, oldCompacted)
    const updatedFolded = await openSqlite(join(h.paths.opencode, 'opencode.db'))
    if (!updatedFolded) return
    updatedFolded.prepare("UPDATE session_message SET time_updated = ?, data = json_set(data, '$.cost', 0.03, '$.tokens.input', 2000) WHERE id = 'history-0'").run(start + 8_000_000)
    updatedFolded.close()
    reference.set('history-0', { cost: 0.03, input: 2000 })
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4003, 40.11)
    state = unpackState(packState(state))!
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4003, 40.11)
    const dbPath = join(h.paths.opencode, 'opencode.db')
    renameSync(dbPath, dbPath + '.away')
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4003, 40.11)
    renameSync(dbPath + '.away', dbPath)
    await scanAgents(state, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    check(4003, 40.11)
  })
})

// ---- Bootstrap-scan compaction (B1) ----
// On the first scan after upgrading from a pre-retention (public) state every saved day is UNSEEDED, so the
// compaction at the top of the OpenCode section folds nothing (seeded-only invariant). That same scan then
// seeds every day and retains every database message; without a second compaction after seeding/rebuild the
// persisted pack stays oversized, its save fails on quota, and every later scan repeats the same oversized
// first-seed scan forever. B1 builds exactly that public-shaped state plus a present database holding 12,000
// recent messages and requires ONE scan to leave a pack that fits.

test('bootstrap scan compacts newly seeded days in the same pass so the packed state fits (B1)', async () => {
  await withHome(async (h) => {
    const st = emptyState()
    // Public-shaped pre-retention state: day aggregates only, no retention fields, no migration flag, and no
    // file cursors yet (the database has never been read by this state).
    delete st.opencodeMigrated
    delete st.opencodeMessages
    delete st.opencodeRemainder
    delete st.opencodeDebitedIds
    assert.equal(st.opencodeMigrated, undefined)
    assert.equal(st.opencodeMessages, undefined)
    assert.equal(st.opencodeRemainder, undefined)
    assert.deepEqual(st.files, {})
    // 12,000 finished messages over the 10 days ending at NOW (2026-11-26..2026-12-05), 1,200 per day, all
    // inside the 30-day age window so only the 4,000 count cap can fold them. Each message carries the fixture
    // defaults (input 1000, cacheRead 500, output 100 + reasoning 20) and $0.01 of OpenCode-recorded cost, so
    // the public-era day aggregate below is exactly what the public scanner would have saved for these rows:
    // per day input 1200*1000, cacheRead 1200*500, output 1200*120, n 1200, c 1200*0.01 = 12.
    const rows: Parameters<typeof makeOpenCodeDb>[1] = []
    for (let daysAgo = 9; daysAgo >= 0; daysAgo--) {
      const date = new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10)
      st.days.opencode[date] = {
        'kimi-k3': { input: 1200 * 1000, cacheRead: 1200 * 500, cacheWrite5m: 0, cacheWrite1h: 0, output: 1200 * 120, n: 1200, c: 12 },
      }
      const dayStart = Date.parse(date + 'T00:00:00Z')
      for (let i = 0; i < 1200; i++) {
        rows.push({ id: `b1-${daysAgo}-${i}-aaaaaaaaaaaaaaaaaaaa`, at: dayStart + i * 1000, cost: 0.01 })
      }
    }
    const db = await makeOpenCodeDb(h.paths.opencode, rows)
    if (!db) return
    db.close()
    // Database truth: 12,000 * $0.01 and 12,000 * (1000 + 500 + 120) tokens.
    const before = agentView(st, 'opencode', NOW).all
    assert.equal(before.cost, 120, 'the public-shaped aggregate carries the database truth before the scan')
    assert.equal(before.tokens, 12_000 * 1620)

    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })

    // Seeding happened in this pass (every day now has a remainder key and the migration flag is set) ...
    assert.equal(st.opencodeMigrated, 1, 'the bootstrap scan completes the migration')
    assert.equal(Object.keys(st.opencodeRemainder ?? {}).length, 10, 'every saved day seeded in the bootstrap scan')
    // ... and the newly seeded days were compacted in the SAME pass: at most the 4,000 cap stays retained.
    assert.equal(Object.keys(st.opencodeMessages ?? {}).length, 4000, 'the bootstrap scan folds newly seeded entries down to the 4000 cap')
    const afterPack = packState(st).join('').length
    assert.ok(afterPack < 2 * 1024 * 1024, `the post-bootstrap pack is under 2 MiB (got ${afterPack})`)
    assert.ok(afterPack < 5_242_880, `the post-bootstrap pack fits the storage quota (got ${afterPack})`)
    // Totals are the database truth, unchanged by seeding plus compaction.
    assert.deepEqual(agentView(st, 'opencode', NOW).all, before, 'bootstrap seeding and compaction preserve the totals')
    assert.equal(agentView(st, 'opencode', NOW).all.cost, 120)
    assert.equal(agentView(st, 'opencode', NOW).all.tokens, 12_000 * 1620)

    // A second scan is a no-op for size and totals: already seeded and already at the cap, nothing folds again.
    await scanAgents(st, { now: NOW, roots: h.roots, kinds: ['opencode'] })
    const secondPack = packState(st).join('').length
    assert.ok(Math.abs(secondPack - afterPack) < 1000, `the second scan leaves the packed length unchanged (got ${secondPack} from ${afterPack})`)
    assert.equal(Object.keys(st.opencodeMessages ?? {}).length, 4000, 'the second scan keeps the same 4000 entries')
    assert.deepEqual(agentView(st, 'opencode', NOW).all, before, 'the second scan preserves the totals')
  })
})

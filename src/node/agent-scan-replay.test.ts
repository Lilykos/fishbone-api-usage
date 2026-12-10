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
import { mkdirSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { join } from 'node:path'
import { agentRoots, scanAgents } from './agent-scan'
import { RECENT_WINDOW_MS, addEvent, agentView, claudeWindow, emptyState, packState, unpackState, type AgentKind, type AgentState, type UsageEvent } from '../core/agents'
import { DAY, NOW, claudeLine, codexTurn, makeAntigravityDb, makeOpenCodeDb, openSqlite, piLine, withHome, type HomePaths } from '../../tests/helpers'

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

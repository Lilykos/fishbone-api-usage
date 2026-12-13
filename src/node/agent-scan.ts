// Reads the coding agents' session files on this machine and folds their usage into an AgentState.
// Only token counts, model names, times and Codex's limit reports are taken from a line; message text is never kept.
// Each file is read once and then only from where it ended, so a rescan costs next to nothing.
// @ts-ignore node typings are not shipped with Orca's types
import { open, readdir, stat } from 'node:fs/promises'
// @ts-ignore node typings are not shipped with Orca's types
import { homedir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's types
import { join } from 'node:path'
import { antigravityModels, antigravityStep } from '../core/antigravity'
import { AGENTS, type AgentEntry, type AgentSource } from '../core/agent-registry'
import { AGENT_KINDS, KEEP_DAYS, RECENT_WINDOW_MS, Seen, addEvent, addOnce, codexStep, compactOpencodeMessages, hash32, opencodeEvent, parseClaude, parsePi, pathKey, prune, seenEpoch, seenKey, type AgentKind, type AgentState, type DayModel, type FileState, type OpencodeFoldedRow, type OpencodeRetainedMessage, type OpencodeRow, type Tokens, type UsageEvent } from '../core/agents'
import { round4 } from '../core/util'

declare const process: { env: Record<string, string | undefined> }
declare const Buffer: any
declare function setImmediate(cb: () => void): void

/** Where each agent keeps its sessions, by kind: folders of JSONL files (Claude Code, Codex, OMP, Pi), the folders OpenCode's database is in (or the database itself), or the folder of Antigravity's per-conversation databases. */
type Roots = Record<AgentKind, string[]>

/** Where each agent keeps its session files: its default folder, and the folder an environment variable names. */
export function agentRoots(env: Record<string, string | undefined> = process.env, home: string = homedir()): Roots {
  const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const claude = [join(home, '.claude', 'projects'), join(env.XDG_CONFIG_HOME || join(home, '.config'), 'claude', 'projects'), ...list(env.CLAUDE_CONFIG_DIR).map((d) => join(d, 'projects'))]
  const codex = [join(home, '.codex', 'sessions'), ...(env.CODEX_HOME ? [join(env.CODEX_HOME, 'sessions')] : [])]
  const dataHome = env.XDG_DATA_HOME || join(home, '.local', 'share')
  const opencode = [env.OPENCODE_DB && env.OPENCODE_DB !== ':memory:' && env.OPENCODE_DB.startsWith('/') ? env.OPENCODE_DB : join(dataHome, 'opencode')]
  // Pi keeps sessions under its config directory; PI_CODING_AGENT_SESSION_DIR overrides just the session folder.
  const piAgent = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent')
  const piSessions = env.PI_CODING_AGENT_SESSION_DIR || join(piAgent, 'sessions')
  // Antigravity's CLI keeps one SQLite database per conversation.
  const antigravity = [join(home, '.gemini', 'antigravity-cli', 'conversations')]
  return { claude: [...new Set(claude)], codex: [...new Set(codex)], omp: [join(home, '.omp', 'agent', 'sessions')], pi: [piSessions], opencode, antigravity }
}

interface Found { path: string; size: number; mtimeMs: number }

async function listJsonl(dir: string, out: Found[], minMtime: number): Promise<void> {
  let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) await listJsonl(p, out, minMtime)
    else if (e.isFile() && e.name.endsWith('.jsonl')) {
      try {
        const s = await stat(p)
        if (s.mtimeMs >= minMtime) out.push({ path: p, size: s.size, mtimeMs: s.mtimeMs })
      } catch { /* gone since it was listed */ }
    }
  }
}

// Small enough that the worker answers the panel between chunks: a big chunk of dense lines can keep it busy for seconds.
const CHUNK = 1024 * 1024
const LF = 0x0a
const USAGE = Buffer.from('"usage":{')
const TOKEN_COUNT = Buffer.from('"token_count"')
const TURN_CONTEXT = Buffer.from('"turn_context"')
const SESSION_META = Buffer.from('"session_meta"')
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r))

interface ScanOptions {
  now: number
  roots: Roots
  /** Which agents to read; both when left out. */
  kinds?: AgentKind[]
  /** Files not seen before are read only when touched within this many days; defaults to all the days the state keeps. */
  maxAgeDays?: number
  /** Called every half second or so with the bytes read so far and the bytes to read in all, so the panel can show progress while a long first scan runs. */
  onProgress?: (done: number, total: number) => void | Promise<void>
  /** Called when one agent could not be read at all (OpenCode's database, say), so the panel can say why. */
  onError?: (kind: AgentKind, message: string) => void
}

/** How each registry `source` is read: the JSONL reader, OpenCode's shared database, or Antigravity's per-conversation databases. */
type ReadKind = 'jsonl' | 'opencode' | 'antigravity'
const SOURCE_READER: Record<AgentSource, ReadKind> = {
  jsonl: 'jsonl',
  'sqlite-db': 'opencode',
  'sqlite-per-conversation': 'antigravity',
}
const AGENT_BY_ID = Object.fromEntries(AGENTS.map((a) => [a.id, a])) as Record<AgentKind, AgentEntry>
/** Which reader a kind uses, taken from its registry `source` so a new kind cannot be missed here. */
const readerOf = (kind: AgentKind): ReadKind => SOURCE_READER[AGENT_BY_ID[kind].source]

/**
 * The per-source error policy and bookmark timing. The reader itself comes from the registry `source`; this table
 * holds only the decisions that cannot be derived from it, so a new kind that reuses an existing source needs no
 * entry here.
 */
interface SourceDispatch {
  /**
   * What one unreadable file or database does: `report` passes it to onError; `retry` skips it quietly and reads
   * again next time. OpenCode reports each database it cannot read, because its cursor then stays put. A JSONL
   * file (still being written, say) and one Antigravity conversation are skipped; the rest of their kind carries on.
   */
  unitError: 'report' | 'retry'
  /** Whether a failure that stops the whole kind (no node:sqlite, OpenCode's day rebuild failing) reaches onError. */
  kindError: boolean
  /**
   * When the bookmark moves. Dedupe relies on this timing, so it is recorded here rather than rediscovered:
   * JSONL advances `st.o` inside readNew as each complete line is handled; OpenCode commits its cursor only after
   * a successful rebuild of the dirty days; Antigravity advances `st.o`/`st.g` inside its try, stopping before a
   * response that is still being written. None of this changes in the low-risk half.
   */
  cursor: string
}

const READNEW_CURSOR = 'readNew: st.o moves on with each complete line'
const SOURCE_DISPATCH: Record<AgentSource, SourceDispatch> = {
  jsonl: { unitError: 'retry', kindError: false, cursor: READNEW_CURSOR },
  'sqlite-db': { unitError: 'report', kindError: true, cursor: 'committed only after a successful day rebuild' },
  'sqlite-per-conversation': { unitError: 'retry', kindError: true, cursor: 'inside the try: st.o stops before a response still being written, st.g after the read' },
}
/** The error policy and bookmark timing for a kind, taken from its registry `source`. */
const dispatchOf = (kind: AgentKind): SourceDispatch => SOURCE_DISPATCH[AGENT_BY_ID[kind].source]

const OPENCODE_SQLITE_ERROR = 'OpenCode keeps its sessions in a database that needs Node 22.5 or newer to read.'
const ANTIGRAVITY_SQLITE_ERROR = 'Antigravity keeps its conversations in databases that need Node 22.5 or newer to read.'

// node:sqlite is a whole builtin and every database reader needs the same one, so it is imported once per worker.
let sqliteModule: Promise<any> | null = null
function loadSqlite(): Promise<any> {
  // @ts-ignore node:sqlite needs Node 22.5 or newer and has no typings here
  return (sqliteModule ??= import('node:sqlite').catch(() => null))
}

/**
 * Opens one database read-only, hands it to `fn`, and closes it whatever happens. `errMsg` is what a Node without
 * node:sqlite is told. This is the only place a session database is opened, for both the scan and the sign-in read.
 */
export async function withDb<T>(path: string, errMsg: string, fn: (db: any) => T): Promise<T> {
  const sqlite = await loadSqlite()
  if (!sqlite) throw new Error(errMsg)
  const db = new sqlite.DatabaseSync(path, { readOnly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** The table names a database has: both SQLite readers choose a query from this one question. */
function tablesOf(db: any): Set<string> {
  return new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name))
}

// ---- Bookkeeping shared by the file and database readers ----

/**
 * The bookmark for a file, or a fresh one when this is its first read. It is not stored here: callers keep it as
 * soon as they have read something (Antigravity keeps it only after a successful read), as they did before.
 */
function fileStateFor(state: AgentState, kind: AgentKind, path: string): FileState {
  return state.files[pathKey(path)] ?? { k: kind, o: 0 }
}

/**
 * A JSONL transcript shorter than its bookmark was truncated or replaced: read it from the start, and forget the
 * Codex bookmarks that belonged to the bytes that are gone. Databases keep a cursor that only moves forward (their
 * reader stops before a response still being written), so this stays JSONL-only.
 */
function resetIfTruncated(st: FileState, size: number): void {
  if (size < st.o) { st.o = 0; delete st.p; delete st.m; delete st.s; delete st.t }
}

/**
 * Drops the bookmarks of files of `kind` that are gone (Claude Code clears old transcripts, for one). With
 * `skipIfEmpty`, nothing is dropped when no file was listed at all: a folder missing for a moment must not wipe
 * the bookmarks of its kind.
 */
function pruneMissing(state: AgentState, kind: AgentKind, listed: Set<string>, opts: { skipIfEmpty?: boolean } = {}): void {
  if (opts.skipIfEmpty && listed.size === 0) return
  for (const [key, v] of Object.entries(state.files)) if (v.k === kind && !listed.has(key)) delete state.files[key]
}

/** Folds every new line of every session file into `state`. Returns how many files had something new. */
export async function scanAgents(state: AgentState, opts: ScanOptions): Promise<number> {
  const { now } = opts
  // Claude's current 5-hour window needs only the last RECENT_WINDOW_MS of minutes. A 120-day first scan must not
  // put every old event into state.recent: that array is looked up linearly and is saved between batches.
  const recentSince = now - RECENT_WINDOW_MS
  const minMtime = now - (opts.maxAgeDays ?? KEEP_DAYS) * 86_400_000
  const kinds = opts.kinds ?? AGENT_KINDS
  const reads = (read: ReadKind): boolean => kinds.some((kind) => readerOf(kind) === read)
  // Counted-copy evidence for the OpenCode loser-debit gate (`countedSeenHour`): the `seen` flat pairs as
  // this scan loaded them, captured at scan entry -- before this scan's JSONL readers add to the shared Seen
  // instance (they write `state.seen` back only at scan end, and the OpenCode path does not use Seen at all,
  // so these pairs are exactly the pre-scan evidence the public scanner saved). No persisted copy is kept:
  // the trade-off is that Seen entries expire 72 hours after they were counted (the `Seen.flat` cutoff at
  // each scan end), so a lazy seeding more than 72 hours after public accounting finds no entry for an id
  // and the gate falls back to the earliest-database pick, bounded by the greater of the picked and counted
  // amounts across their buckets (as before). Within the window this is the same evidence the retired
  // persisted snapshot carried, just not stored between scans.
  const countedSeen = new Map<number, number>()
  for (let i = 0; i + 1 < state.seen.length; i += 2) {
    const key = state.seen[i], hour = state.seen[i + 1]
    if (typeof key === 'number' && Number.isFinite(key) && typeof hour === 'number' && Number.isFinite(hour)) countedSeen.set(key, hour)
  }
  // The per-kind error policy is read from the dispatch table, so which failures the panel hears about is a
  // decision in one place rather than a side effect of which loop they happen in.
  const reportUnit = (kind: AgentKind, e: unknown, fallback: string): void => {
    if (dispatchOf(kind).unitError === 'report') opts.onError?.(kind, e instanceof Error ? e.message : fallback)
  }
  const reportKind = (kind: AgentKind, e: unknown, fallback: string): void => {
    if (dispatchOf(kind).kindError) opts.onError?.(kind, e instanceof Error ? e.message : fallback)
  }
  const found: { f: Found; kind: AgentKind }[] = []
  for (const kind of kinds) {
    if (readerOf(kind) !== 'jsonl') continue
    // A JSONL kind with no line parser (and not Codex) is a wiring mistake: surface it once here instead of
    // throwing per file into the retry-silent path below, where the cursor would never advance and nothing
    // would ever be reported. handle()'s throw stays as a backstop.
    if (kind !== 'codex' && !LINE_PARSERS[kind]) {
      opts.onError?.(kind, `no JSONL parser for agent kind '${kind}'`)
      continue
    }
    const list: Found[] = []
    for (const root of opts.roots[kind]) await listJsonl(root, list, 0)
    const listed = new Set<string>()
    for (const f of list) {
      listed.add(pathKey(f.path))
      const known = state.files[pathKey(f.path)]
      if (known ? f.size !== known.o : f.mtimeMs >= minMtime) found.push({ f, kind })
    }
    // Files that are gone (Claude Code clears old transcripts) need no bookmark. Nothing is dropped when no file was listed at all.
    pruneMissing(state, kind, listed, { skipIfEmpty: true })
  }
  const seen = new Seen(state.seen, now)
  state.seen = seen.snapshot
  let touched = 0
  // Progress counts bytes, not files: a handful of huge session files are most of a first read.
  const total = found.reduce((sum, { f }) => { const o = state.files[pathKey(f.path)]?.o ?? 0; return sum + (f.size > o ? f.size - o : f.size) }, 0)
  let done = 0
  let reported = 0
  const report = async (force: boolean): Promise<void> => {
    if (!opts.onProgress || (!force && Date.now() - reported < 500)) return
    reported = Date.now()
    await opts.onProgress(Math.min(done, total), total)
  }
  for (let i = 0; i < found.length; i++) {
    const { f, kind } = found[i]
    const key = pathKey(f.path)
    const st = fileStateFor(state, kind, f.path)
    resetIfTruncated(st, f.size)
    state.files[key] = st
    if (f.size > st.o) {
      try {
        await readNew(f.path, f.size, st, state, seen, recentSince, async (n) => { done += n; await report(false) })
        touched++
      } catch (e) {
        // Unreadable for now (being written, say): a JSONL file is skipped and tried again next time.
        reportUnit(kind, e, 'could not read the session file')
      }
    }
    await report(false)
    await yieldNow()
  }
  if (reads('opencode')) {
    // Compact retained messages older than 30 days into their seeded days' remainders BEFORE any database
    // work (see `compactOpencodeMessages`): a state loaded from disk oversized shrinks in memory before
    // anything tries to save again this scan, and the fold stands even if every database read below then
    // fails -- the mutated state is what the worker saves after this scan, and if that save still fails
    // (oversized mid-transition), the next scan redoes the fold from the saved state and saves then.
    compactOpencodeMessages(state, now)
    // Snapshot cursors for loser-debit eligibility (rounds 6-8): the first OpenCode scan of a state with no
    // snapshot yet captures, per opencode database key present in `state.files` AT SCAN ENTRY -- before
    // `scanOpencode` below creates entries for databases first seen in this scan -- that entry's packed
    // cursor (`files[key].o`), and persists the map as `opencodeSeedCursors`, never to be recaptured. For a
    // public-branch state those entries are exactly the databases the public scanner knew and the cursors it
    // packed, because that scanner created a file entry per database it read. A loser copy debits a
    // remainder only when its database is in this snapshot AND it was already finished at that accounting:
    // its `time_completed` is a finite number greater than zero at or under the snapshot cursor for its
    // database (see `rebuildOpencodeDays`). A
    // copy in a database outside the snapshot was never counted by the scanner that saved the aggregates,
    // and a copy in a snapshot database that finished only later (completed after the packed cursor, at the
    // same or an older update) was not counted either; debiting for either could erase an unrelated absent
    // row sharing its bucket. Winner retention is not gated by the snapshot. Accepted residual, bounded by
    // the loser amount in its bucket: a backdated loser inserted AFTER public accounting into a snapshot
    // database with a completed time at or under the snapshot cursor can still debit wrongly (unknowable
    // from the state and the present databases), and a renamed database is a new key outside the snapshot,
    // so its copies never debit -- the remainder is preserved at the price of a possible double count up to
    // that loser amount. A fresh state normally captures the empty entry set of its first scan; that is
    // uniform and safe there, because a fresh state's days are built by retention itself and its remainders
    // seed empty.
    if (state.opencodeSeedCursors === undefined) {
      const cursors: Record<string, number> = {}
      for (const [key, f] of Object.entries(state.files)) if (f.k === 'opencode') cursors[key] = typeof f.o === 'number' && Number.isFinite(f.o) && f.o >= 0 ? f.o : 0
      state.opencodeSeedCursors = cursors
    }
    const dbs = await opencodeDbs(opts.roots.opencode)
    const listedKeys = new Set(dbs.map((p) => pathKey(p)))
    // Reappearance detection (round 10): a listed snapshot database whose persisted presence flag says it
    // was absent at the previous scan's listing (false, or absent in a pre-tracking state). Computed from
    // the flags as they stand at this scan's entry, before this scan updates them below. A brand-new
    // database is outside the snapshot and never qualifies, so its loser copies stay ineligible globally
    // (its winner copies still retain through the normal scan). The consumption pass for these databases
    // runs after the rebuild within the success block, and the presence flags themselves are updated only
    // there, after it: a failed scan or rebuild leaves the flags untouched, so the reappearance is
    // retried next scan instead of being lost. On a first-ever scan every listed database qualifies
    // against the absent flag, which is safe: a fresh state's snapshot is empty (nothing qualifies), and
    // on an upgrade scan the seeding debits are already ledger-marked before the pass runs, so it skips
    // every id it would otherwise debit again.
    const reappeared = dbs.filter((p) => { const k = pathKey(p); return state.opencodeSeedCursors?.[k] !== undefined && state.files[k]?.present !== true })
    const scans: OpencodeScan[] = []
    const dirty = new Set<string>()
    const migrate = state.opencodeMigrated !== 1
    let failed = false
    for (const db of dbs) {
      try {
        const scan = await scanOpencode(state, db)
        scans.push(scan)
        for (const day of scan.days) dirty.add(day)
        if (scan.added) touched++
      } catch (e) {
        failed = true
        reportUnit('opencode', e, 'could not read the OpenCode database')
      }
      await yieldNow()
    }
    // A state saved before the replay fix can hold inflated OpenCode days. Rebuild every retained day from the
    // database once (rebuildOpencodeDays is told this is the repair migration). A day with no finished row is
    // left untouched, so this repairs the source-backed history without silently erasing removed days. A day
    // first seeded by this rebuild keeps the unaccounted part of its saved aggregate as a remainder, exactly as
    // a lazy pre-retention seeding does, so a database absent at upgrade cannot erase the spend it carried.
    if (migrate) for (const day of Object.keys(state.days.opencode)) dirty.add(day)
    // Seeding must also run whenever a saved day is still unseeded (no remainder key for it), even when this
    // scan added no dirty day at all: the only rows at a database's cursor may be unfinished rows, which
    // `scanOpencode` advances the cursor over without dirtying their day, so a guard on `dirty.size` alone
    // would skip the seeding rebuild indefinitely after such databases return unchanged. The rebuild itself
    // takes the unseeded saved days as its seeding dates and still defers a wholly missing day (see there);
    // cursor commit below is unchanged, so each later scan simply retries until the day seeds.
    const hasUnseededSavedDay = Object.keys(state.days.opencode).some((day) => state.opencodeRemainder?.[day] === undefined)
    // Cursors are committed only after a successful rebuild, so a read or rebuild failure is retried on the next
    // scan instead of moving past the rows that were not reflected in the aggregate.
    if (!failed) {
      try {
        if (dirty.size || hasUnseededSavedDay) await rebuildOpencodeDays(state, dbs, dirty, migrate, countedSeen)
        // Reappearance consumption (round 10) runs after the rebuild, so an id whose debit this same scan
        // already took at seeding is ledger-marked and skipped here; it also runs when no rebuild ran at
        // all (a returning database whose unchanged rows sit below its cursor adds no dirty day), which is
        // exactly the seeded-day geometry it exists for. A throw here leaves cursors uncommitted and
        // presence flags untouched, so the next scan retries the whole pass.
        if (reappeared.length) await consumeReappearedLosers(state, reappeared, countedSeen)
        // Compact again after the rebuild (B1): the fold at the top of this section only touches seeded days,
        // and a bootstrap scan has none -- every saved day is unseeded then, so it folds nothing. This same
        // scan seeds those days and retains every database message; without a second fold the state saved
        // after this scan carries the full unseeded retention, and every later scan repeats the same
        // oversized first-seed scan. Folding here, after seeding and the reappearance pass and before the
        // cursor commit, bounds the retained map in the same pass that grew it. When this whole block is
        // skipped because a database read failed (`failed`), the fold is simply deferred: the next
        // successful scan seeds (if needed) and folds then.
        compactOpencodeMessages(state, now)
        for (const scan of scans) {
          const f = state.files[scan.key]
          if (f) f.o = scan.next
          else state.files[scan.key] = { k: 'opencode', o: scan.next }
        }
        // Presence for the next scan's reappearance detection: listed databases present, every other
        // persisted OpenCode entry absent. Committed only on this success path (see `reappeared` above).
        for (const [key, f] of Object.entries(state.files)) if (f.k === 'opencode') f.present = listedKeys.has(key)
        for (const db of dbs) { const k = pathKey(db); const f = state.files[k]; if (f) f.present = true; else state.files[k] = { k: 'opencode', o: 0, present: true } }
        if (migrate) state.opencodeMigrated = 1
      } catch (e) {
        reportKind('opencode', e, 'could not rebuild the OpenCode day')
      }
    }
  }
  if (reads('antigravity')) {
    try {
      touched += await scanAntigravity(state, opts.roots.antigravity, seen, minMtime)
    } catch (e) {
      reportKind('antigravity', e, 'could not read the Antigravity conversations')
    }
  }
  await report(true)
  state.seen = seen.flat(now)
  state.scannedAt = now
  prune(state, now)
  return touched
}

async function readNew(path: string, size: number, st: FileState, state: AgentState, seen: InstanceType<typeof Seen>, recentSince: number, onBytes: (n: number) => Promise<void>): Promise<void> {
  const fh = await open(path, 'r')
  try {
    let pos = st.o
    let carry: any = Buffer.alloc(0)
    while (pos < size) {
      const want = Math.min(CHUNK, size - pos)
      const chunk = Buffer.allocUnsafe(want)
      const { bytesRead } = await fh.read(chunk, 0, want, pos)
      if (bytesRead === 0) break
      pos += bytesRead
      await onBytes(bytesRead)
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead)
      const end = buf.lastIndexOf(LF) + 1
      // buf starts at st.o (any carried-over bytes are the unfinished line that began there).
      if (end > 0) {
        processLines(buf, end, st, state, seen, recentSince)
        st.o += end
      }
      carry = buf.subarray(end)
      await yieldNow()
    }
  } finally {
    await fh.close()
  }
}

function processLines(buf: any, end: number, st: FileState, state: AgentState, seen: InstanceType<typeof Seen>, recentSince: number): void {
  let s = 0
  while (s < end) {
    let e = buf.indexOf(LF, s)
    if (e === -1 || e > end) e = end
    if (e > s) handle(buf, s, e, st, state, seen, recentSince)
    s = e + 1
  }
}

/** How one JSONL line of a kind becomes a usage event. Codex is not here: its lines are stateful (codexStep). */
const LINE_PARSERS: Partial<Record<AgentKind, { parse: (line: unknown) => UsageEvent | null; recent?: boolean }>> = {
  // Only Claude keeps minute-level detail for its current 5-hour window.
  claude: { parse: (line) => parseClaude(line), recent: true },
  omp: { parse: (line) => parsePi(line, 'omp') },
  pi: { parse: (line) => parsePi(line, 'pi') },
}

function handle(buf: any, s: number, e: number, st: FileState, state: AgentState, seen: InstanceType<typeof Seen>, recentSince: number): void {
  const parser = LINE_PARSERS[st.k]
  if (parser) {
    const hit = buf.indexOf(USAGE, s)
    if (hit < 0 || hit >= e) return
    const ev = parser.parse(parse(buf, s, e))
    if (ev) addOnce(state, st.k, ev, seen, parser.recent ? { recentSince } : {})
    return
  }
  // Codex is the one stateful JSONL reader. Any other kind with no line parser is a wiring mistake (a registry
  // kind whose scan support was forgotten), so it throws into scanAgents' existing per-file JSONL error path
  // instead of being silently read as Codex.
  if (st.k !== 'codex') throw new Error(`no JSONL parser for agent kind '${st.k}'`)
  const sm = buf.indexOf(SESSION_META, s)
  const isMeta = sm >= 0 && sm < e
  const tc = buf.indexOf(TOKEN_COUNT, s)
  const isCount = tc >= 0 && tc < e
  const tx = isMeta || isCount ? -1 : buf.indexOf(TURN_CONTEXT, s)
  if (!isMeta && !isCount && !(tx >= 0 && tx < e)) return
  const step = codexStep(st, parse(buf, s, e))
  // The limits are taken before, and whatever happens to, the event's dedupe: a replayed token_count still reports
  // them, as it did when this branch skipped the event after reading its limits.
  if (step.limits && (!state.limits || step.limits.t >= state.limits.t)) state.limits = step.limits
  if (step.event) addOnce(state, 'codex', step.event, seen)
}

function parse(buf: any, s: number, e: number): unknown {
  try {
    return JSON.parse(buf.toString('utf8', s, e))
  } catch {
    return null
  }
}

// ---- OpenCode keeps its sessions in one SQLite database, not in JSONL files ----

const DB_NAME = /^opencode.*\.db$/i

/** The OpenCode database files: the ones in its data folder, or the one named outright. */
export async function opencodeDbs(roots: string[]): Promise<string[]> {
  const out: string[] = []
  for (const root of roots) {
    if (root.endsWith('.db')) {
      try { await stat(root); out.push(root) } catch { /* not there */ }
      continue
    }
    try {
      for (const e of await readdir(root, { withFileTypes: true })) if (e.isFile() && DB_NAME.test(e.name)) out.push(join(root, e.name))
    } catch { /* no OpenCode here */ }
  }
  return out.sort()
}

const exists = async (p: string): Promise<boolean> => { try { await stat(p); return true } catch { return false } }
const anyExists = async (list: string[]): Promise<boolean> => { for (const p of list) if (await exists(p)) return true; return false }
/** How each registry `source` says it is present: a folder that exists, or a database list that is not empty. */
const PRESENT: Record<AgentSource, (roots: string[]) => Promise<boolean>> = {
  jsonl: (roots) => anyExists(roots),
  'sqlite-db': async (roots) => (await opencodeDbs(roots)).length > 0,
  'sqlite-per-conversation': async (roots) => (await antigravityDbs(roots)).length > 0,
}
/** Which agents have anything on this machine to read: their folder, or OpenCode's/Antigravity's databases. */
export async function presentKinds(roots: Roots): Promise<Record<AgentKind, boolean>> {
  const present = {} as Record<AgentKind, boolean>
  for (const agent of AGENTS) present[agent.id] = await PRESENT[agent.source](roots[agent.id])
  return present
}

// Forked sessions copy their parent's messages: those before the fork belong to the parent and are skipped.
const MSG_FIELDS = (j: string): string => `message.id AS id, message.time_created AS ms, message.time_updated AS updated,
    json_extract(message.data, '$.time.completed') AS completed,
    json_extract(message.data, '${j === 'v2' ? '$.model.providerID' : '$.providerID'}') AS providerId,
    json_extract(message.data, '${j === 'v2' ? '$.model.id' : '$.modelID'}') AS modelId,
    json_extract(message.data, '$.tokens.input') AS input, json_extract(message.data, '$.tokens.output') AS output,
    json_extract(message.data, '$.tokens.reasoning') AS reasoning, json_extract(message.data, '$.tokens.cache.read') AS cacheRead,
    json_extract(message.data, '$.tokens.cache.write') AS cacheWrite, json_extract(message.data, '$.cost') AS cost`
/**
 * The one OpenCode query, for the schema version the database has. An install upgraded from the first version has
 * both table sets (its old rows were copied into the new ones), so the newer pair wins. `dayWindow` asks for a
 * whole day by creation time (two parameters) instead of the incremental read; `cursor` adds the
 * `time_updated >= ?` bound the incremental read needs once a bookmark exists. Null when it has neither schema.
 */
function opencodeSql(tables: Set<string>, dayWindow = false, cursor = false): string | null {
  const v2 = tables.has('session_message') && tables.has('session_v2')
  if (!v2 && !(tables.has('message') && tables.has('session'))) return null
  const from = v2
    ? `FROM session_message AS message JOIN session_v2 AS session ON session.id = message.session_id
  WHERE message.type = 'assistant' AND (session.fork_session_id IS NULL OR message.time_created >= session.time_created)`
    : `FROM message AS message JOIN session AS session ON session.id = message.session_id
  WHERE json_extract(message.data, '$.role') = 'assistant'`
  // A day is rebuilt from the rows' creation time, the same clock opencodeEvent uses for its UTC date.
  const where = dayWindow ? ' AND message.time_created >= ? AND message.time_created < ?' : cursor ? ' AND message.time_updated >= ?' : ''
  return `SELECT ${MSG_FIELDS(v2 ? 'v2' : 'v1')} ${from}${where}`
}

interface OpencodeScan {
  key: string
  /** The cursor to commit only after the dirty days have been rebuilt. */
  next: number
  /** UTC days touched by a finished assistant message; the caller rebuilds these. */
  days: Set<string>
  added: boolean
}

/** A finished row wins over an unfinished copy; otherwise the newest update wins. */
function preferOpencode(a: OpencodeRow & { updated: number }, b: OpencodeRow & { updated: number }): boolean {
  const af = a.completed !== null, bf = b.completed !== null
  if (af !== bf) return af
  return (Number.isFinite(a.updated) ? a.updated : 0) > (Number.isFinite(b.updated) ? b.updated : 0)
}

/** A present finished row reduced to its event plus the preference fields (`time_updated`, finished) it is compared by. */
interface PresentOpencode {
  ev: UsageEvent
  updated: number
  finished: boolean
}

/**
 * Reads the OpenCode rows changed since the cursor and reports the UTC days they belong to. It does not add to
 * the day aggregates: a changed row must replace its old contribution, not be added on top, and replaying the
 * cursor row must not count it again. The caller rebuilds touching days from the database(s) instead.
 */
async function scanOpencode(state: AgentState, dbPath: string): Promise<OpencodeScan> {
  // Checked before the bookmark is made, so a Node without node:sqlite leaves the state as it found it.
  if (!(await loadSqlite())) throw new Error(OPENCODE_SQLITE_ERROR)
  const key = pathKey(dbPath)
  const st = fileStateFor(state, 'opencode', dbPath)
  state.files[key] = st
  const days = new Set<string>()
  let added = false
  let next = st.o
  await withDb(dbPath, OPENCODE_SQLITE_ERROR, (db) => {
    // An install upgraded from the first version has both: its old rows were copied into the new tables.
    const cursor = st.o > 0
    const sql = opencodeSql(tablesOf(db), false, cursor)
    if (!sql) return
    const rows = (cursor ? db.prepare(sql).all(st.o) : db.prepare(sql).all()) as (OpencodeRow & { updated: number })[]
    for (const row of rows) {
      if (Number.isFinite(row.updated) && row.updated > next) next = row.updated
      const ev = opencodeEvent(row)
      if (!ev) continue
      days.add(ev.date)
      added = true
    }
  })
  return { key, next, days, added }
}

/** Subtracts token counts (and a message count) from a stored row, clamping every field at zero. */
function subtractTokens(row: DayModel, tokens: Tokens, n: number): void {
  row.input = Math.max(0, row.input - tokens.input)
  row.cacheRead = Math.max(0, row.cacheRead - tokens.cacheRead)
  row.cacheWrite5m = Math.max(0, row.cacheWrite5m - tokens.cacheWrite5m)
  row.cacheWrite1h = Math.max(0, row.cacheWrite1h - tokens.cacheWrite1h)
  row.output = Math.max(0, row.output - tokens.output)
  row.n = Math.max(0, row.n - n)
}

/**
 * Subtracts one message's contribution from a stored remainder row. Tokens are clamped at zero. Money is
 * subtracted in the rounded space the rebuild adds in: `addEvent` rounds each raw cost to the 4-decimal grid
 * as it folds it in, so the subtrahend is `round4` of the raw cost too. Subtracting the raw cost from an
 * already-rounded saved field would leave a phantom grid unit behind (a raw $0.00005 saved as $0.0001,
 * minus $0.00005 raw, rounds back up to a $0.0001 remainder) that the rebuild then rounds up a second time.
 *
 * A negative money remainder is left alone: it is the signed rounding difference `remainderFromAggregate`
 * seeded (see there), not a share of spend a returning message represents, so consuming against it would
 * either wipe it to zero (inflating the rebuilt bucket by up to the rounding spread) or drive it further
 * negative (erasing the returning message's whole cost). Leaving it in place bounds the interaction to
 * absorbing the first few grid units of the bucket's rebuilt fold, exactly the spread that created it.
 */
function subtractContribution(row: DayModel, tokens: Tokens, n: number, cost: number, via: number): void {
  subtractTokens(row, tokens, n)
  if (row.c !== undefined && row.c >= 0) row.c = round4(Math.max(0, row.c - round4(cost)))
  if (row.v !== undefined && row.v >= 0) row.v = round4(Math.max(0, row.v - round4(via)))
}

/** Whether a stored day/model row is down to nothing after subtraction. */
const rowIsEmpty = (row: DayModel): boolean => !row.input && !row.cacheRead && !row.cacheWrite5m && !row.cacheWrite1h && !row.output && !row.n && !row.c && !row.v

/**
 * The part of a saved day aggregate that the given messages do not account for, per model. This is the
 * remainder a day rebuilt for the first time from a pre-retention state carries for rows that were already
 * absent at that moment: the saved aggregate minus the base messages (the already-retained entries for the
 * day, or else the winning present rows landing on it -- see the seeding loop in `rebuildOpencodeDays`)
 * minus the picked losing copies landing on it, which the caller passes already deduped to at most one
 * copy per message id across all buckets and in the order described next.
 *
 * Money is subtracted per bucket as those messages' total folded through the same sequential `round4` step
 * `addEvent` applies (`row.c = round4(row.c + cost)` per message, likewise for `v` on via messages), with
 * the base messages in exactly the order the rebuild will add them back for that bucket, so the seeded
 * fold is the rebuild's own fold for them -- never the raw sum, which would leave a phantom grid unit
 * behind at the rounding boundary (a raw $0.00005 saved as $0.0001 must seed a zero remainder).
 *
 * The money remainder is signed, bounded below by one grid unit ($0.0001) per folded message in the bucket.
 * Sequential rounding can drift a fold by at most half a grid unit per step against the exact sum, so two
 * folds of the same messages in different orders (the order a saved aggregate was folded in is unknown --
 * a public-era scan folded its databases in a different order than this rebuild does) differ by at most
 * one grid unit per message. When the visible set is the counted set the remainder is therefore exactly
 * that difference, possibly negative, and the rebuilt bucket -- the rebuild's fold plus this remainder,
 * clamped at zero there -- totals the saved aggregate exactly whatever order either scan used. The bound
 * keeps a genuinely pricier winner or loser copy from seeding a large negative remainder that would eat
 * real spend: beyond a few grid units the remainder stops at `-bound`, the rebuilt bucket keeps the
 * winner's fold (less at most the bound), and a later genuinely new message in the bucket likewise only
 * ever absorbs up to the bound while the negative remainder persists (`subtractContribution` leaves a
 * negative money remainder untouched, and only the seeding that created it can). Tokens and counts are
 * integers folded exactly, so they stay clamped at zero as before.
 */
function remainderFromAggregate(aggregate: Record<string, DayModel> | undefined, base: UsageEvent[], losers: UsageEvent[]): Record<string, DayModel> {
  const out: Record<string, DayModel> = {}
  for (const [model, row] of Object.entries(aggregate ?? {})) out[model] = { ...row }
  const foldedCost = new Map<string, number>()
  const foldedVia = new Map<string, number>()
  const costCount = new Map<string, number>()
  const viaCount = new Map<string, number>()
  for (const ev of [...base, ...losers]) {
    const row = out[ev.model]
    if (!row) continue
    subtractTokens(row, ev.tokens, 1)
    if (ev.cost !== undefined) {
      foldedCost.set(ev.model, round4((foldedCost.get(ev.model) ?? 0) + ev.cost))
      costCount.set(ev.model, (costCount.get(ev.model) ?? 0) + 1)
      if (ev.via) {
        foldedVia.set(ev.model, round4((foldedVia.get(ev.model) ?? 0) + ev.cost))
        viaCount.set(ev.model, (viaCount.get(ev.model) ?? 0) + 1)
      }
    }
  }
  for (const model of new Set([...foldedCost.keys(), ...foldedVia.keys()])) {
    const row = out[model]
    if (!row) continue
    const seededC = foldedCost.get(model)
    if (seededC !== undefined && row.c !== undefined) row.c = round4(Math.max(row.c - seededC, -0.0001 * (costCount.get(model) ?? 0)))
    const seededV = foldedVia.get(model)
    if (seededV !== undefined && row.v !== undefined) row.v = round4(Math.max(row.v - seededV, -0.0001 * (viaCount.get(model) ?? 0)))
    // A row whose money remainder is negative (and everything else zero) is not empty: it is the signed
    // rounding difference the rebuild must apply to land back on the saved total.
    if (rowIsEmpty(row)) delete out[model]
  }
  return out
}

/** One visible finished copy of a message, with the fields the loser-copy choice is made by. */
interface LoserCopy {
  ev: UsageEvent
  /** The source row's `time_updated` (0 when it had none). */
  updated: number
  finished: boolean
  /** Position in database iteration order across the whole rebuild window (earliest first). */
  seq: number
  /** The copy's database pathKey: only copies in the persisted snapshot, finished by its cursor, may debit. */
  dbKey: string
  /** The copy's database position in the sorted iteration order (earliest database first). */
  dbRank: number
}

/**
 * Picks at most one loser copy per message id, across all buckets. The saved aggregate a seeding
 * subtraction debits counted exactly one copy of the id in total, so debiting one copy in every bucket
 * where a loser sits would debit that id repeatedly and erase unrelated absent rows sharing those
 * buckets. Which copy was counted is unknown, so the pick is the copy the public scanner most plausibly
 * counted: the eligible copy in the earliest database in the sorted iteration order (the first database
 * a first-wins scan of the sorted databases would have counted the id from), tie-broken within that one
 * database by the existing preference -- finished first, then newest `time_updated`, then earliest in
 * iteration order -- for the rare case of several copies of one id in a single database. If the public
 * scanner actually counted a different loser copy, the error is bounded by the greater of the picked
 * copy's amount and the counted copy's amount: the counted copy's bucket keeps that amount too much in
 * its remainder and the picked copy's bucket loses its amount, and no other row is affected.
 */
function pickLoserCopies(copies: LoserCopy[]): LoserCopy[] {
  let best: LoserCopy | undefined
  for (const copy of copies) {
    if (!best) {
      best = copy
      continue
    }
    const better =
      copy.dbRank !== best.dbRank
        ? copy.dbRank < best.dbRank
        : copy.finished !== best.finished
          ? copy.finished
          : copy.updated !== best.updated
            ? copy.updated > best.updated
            : copy.seq < best.seq
    if (better) best = copy
  }
  return best ? [best] : []
}

/** The hour-bucket size `Seen` stores (`floor(t / HOUR)` in agents.ts), for counted-copy identification. */
const SEEN_HOUR_MS = 3_600_000

/**
 * The hour bucket the public scanner recorded for this id's counted copy, from the live Seen map captured at
 * scan entry (`countedSeen`, built from `state.seen` in `scanAgents`), or undefined when the map holds no
 * entry for the id. The derivation is the one `opencodeEvent`/`Seen` use: the copy's key is
 * `hash32('opencode:' + id)` (`ev.key`, `t = ev.t`), and the generation is applied exactly as `seenKey`
 * does -- generation 0 is the identity, which is also what the public scanner stored (it predates
 * generations, so its entries are the raw key). The raw key is checked as a fallback under a nonzero
 * generation, because a public-era entry stays raw even if a later forget bumped the generation beside it.
 * No entry (the 72-hour Seen horizon already dropped it, or the state never carried one) means no
 * counted-copy evidence for the id: the fallback pick applies.
 */
function countedSeenHour(countedSeen: Map<number, number>, state: AgentState, id: string): number | undefined {
  const rawKey = hash32(`opencode:${id}`)
  const epoch = seenEpoch(state, 'opencode')
  const keyed = countedSeen.get(seenKey('opencode', rawKey, epoch))
  if (keyed !== undefined) return keyed
  return epoch === 0 ? undefined : countedSeen.get(rawKey)
}

/**
 * The counted-copy gate over a set of eligible, different-bucket loser copies (round 9). When the live Seen
 * map has an entry for the id, the public scanner counted exactly one copy of it -- the one whose hour
 * bucket the Seen entry recorded -- and only that copy may debit:
 *
 * - the winner copy is in that hour bucket: the public scanner counted the winner (or a copy in the same
 *   hour indistinguishable from it), so debiting a loser would erase an unrelated absent share; no copy is
 *   pickable.
 * - a loser copy is in that hour bucket (and the winner is not): that loser is the counted copy; the
 *   existing pick order chooses among the counted copies in the bucket, one debit.
 * - no visible copy is in that hour bucket: the counted copy is absent or deleted, and the remainder
 *   legitimately holds its amount; debit nothing.
 *
 * `winnerHour` is the visible winner copy's hour bucket, or undefined when the winner copy itself is not
 * among the visible copies (a retained winner whose own row is in an absent database): its hour is then
 * unknown and only the loser side of the rule can be judged. With no Seen entry the copies pass through
 * ungated -- the pre-existing earliest-database fallback pick then decides, bounded as `pickLoserCopies`
 * documents. The Seen map is keyed by the 32-bit Seen hash, so two ids colliding under that hash share one
 * counted hour; the gate can then no-debit the earlier id (its copies match no visible hour), bounded by
 * that loser's amount in its bucket -- the same collision the string ledger no longer has.
 */
function countedGatedCopies(countedSeen: Map<number, number>, state: AgentState, id: string, winnerHour: number | undefined, copies: LoserCopy[]): LoserCopy[] {
  const seenHour = countedSeenHour(countedSeen, state, id)
  if (seenHour === undefined) return copies
  if (winnerHour !== undefined && winnerHour === seenHour) return []
  return copies.filter((copy) => Math.floor(copy.ev.t / SEEN_HOUR_MS) === seenHour)
}

/**
 * The hour bucket of the visible copy that a retained entry represents, when that copy is among `copies`:
 * same day and model as the retained entry and, when the entry stores `time_updated`, the same update.
 * Retained entries store no creation time, so a retained winner rebuilt from the retained map has an
 * unknown hour unless its own row is visible in the same collection -- the full-scan seeding collections
 * normally include it, and the reappearance pass includes the returning database's rows. Undefined when no
 * visible copy matches (the winner row is in an absent database or outside the collection window).
 */
function matchingCopyHour(copies: { ev: UsageEvent; updated: number }[], retained: OpencodeRetainedMessage): number | undefined {
  for (const copy of copies) {
    if (copy.ev.date !== retained.date || copy.ev.model !== retained.model) continue
    if (typeof retained.updated === 'number' && Number.isFinite(retained.updated) && copy.updated !== retained.updated) continue
    return Math.floor(copy.ev.t / SEEN_HOUR_MS)
  }
  return undefined
}

/**
 * The eligible-loser test shared by the rebuild's loser collection and the reappearance consumption pass:
 * the copy's database is in the persisted snapshot (a usable cursor for it) AND the copy was already
 * finished at public accounting -- its raw `completed` value is a finite number greater than zero at or
 * under that database's snapshot cursor. Any non-null `completed` is finished for `opencodeEvent`
 * (including 0 and strings), so eligibility is stricter: a completion of 0, a negative or non-finite
 * value, or any string never debits, and no string is coerced to a number to become eligible. Returns the
 * copy's event, or null when it cannot debit.
 */
function eligibleLoserEvent(row: OpencodeRow & { updated: number }, snapshotCursor: number | undefined): UsageEvent | null {
  if (snapshotCursor === undefined || !Number.isFinite(snapshotCursor)) return null
  if (typeof row.completed !== 'number' || !Number.isFinite(row.completed) || row.completed <= 0 || row.completed > snapshotCursor) return null
  return opencodeEvent(row)
}

/** A retained entry as the event a day rebuild folds it with. */
function retainedAsEvent(m: OpencodeRetainedMessage): UsageEvent {
  return { t: Date.parse(m.date + 'T00:00:00Z'), date: m.date, model: m.model, tokens: { ...m.tokens }, key: null, cost: m.cost, via: m.via }
}

/**
 * Rebuilds one seeded day's aggregate from its retained messages plus its remainder, exactly as the main
 * rebuild loop does: the day is deleted and re-folded, remainder tokens and counts add per model, a signed
 * money remainder lands the bucket back on its saved total with the aggregate clamped at zero, an
 * all-zero bucket row drops (keeping a legitimate zero-cost row with tokens or a count), and the day goes
 * with it when no rows remain. A day with no remainder key is not seeded and is left untouched.
 */
function rebuildDayAggregate(state: AgentState, day: string, retainedEvs?: UsageEvent[]): void {
  const remainder = state.opencodeRemainder
  if (!remainder || !Object.prototype.hasOwnProperty.call(remainder, day)) return
  const evs = retainedEvs ?? Object.values(state.opencodeMessages ?? {}).filter((m) => m.date === day).map(retainedAsEvent)
  delete state.days.opencode[day]
  for (const ev of evs) addEvent(state, 'opencode', ev)
  const dayMap = (state.days.opencode[day] ??= {})
  for (const [model, stored] of Object.entries(remainder[day])) {
    const row = (dayMap[model] ??= { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0 })
    row.input += stored.input; row.cacheRead += stored.cacheRead; row.cacheWrite5m += stored.cacheWrite5m
    row.cacheWrite1h += stored.cacheWrite1h; row.output += stored.output; row.n += stored.n
    // A signed money remainder lands the bucket back on its saved total; the aggregate itself never goes
    // below zero (a remainder-only bucket has no fold to absorb a negative remainder).
    if (stored.c !== undefined) row.c = round4(Math.max(0, (row.c ?? 0) + stored.c))
    if (stored.v !== undefined) row.v = round4(Math.max(0, (row.v ?? 0) + stored.v))
  }
  // Drop a bucket row that ended all-zero (tokens, count and money clamped to nothing -- a loser-only
  // bucket whose negative remainder clamped): it is not a real retained day/model row, and keeping it
  // would move `trackedSince` onto a phantom day. A legitimate zero-cost row with tokens or a count
  // survives (`rowIsEmpty` is false for it), as does a day with any retained entry. The remainder row
  // itself stays in `opencodeRemainder` (the signed rounding adjustment), only the rebuilt aggregate
  // row is dropped; the day goes with it when no rows remain.
  for (const [model, row] of Object.entries(dayMap)) if (rowIsEmpty(row)) delete dayMap[model]
  if (!Object.keys(dayMap).length) delete state.days.opencode[day]
}

/**
 * The reappearance pass (round 10, winner upsert added round 9): for each snapshot database that was
 * absent at the previous scan's listing and is present now, a full scan of that database alone finds the
 * ids it covers. Per id, the best copy in this database is judged against the retained entry by the same
 * preference ordering as the normal upsert path (finished over unfinished, then newest `time_updated`):
 *
 * - A finished best copy that WINS over the retained entry is upserted here, through those same mechanics
 *   (the retained entry is replaced by the winning copy's fields, `updated`/`finished` included), and both
 *   the old retained day and the winner day join the affected rebuild set. This is not assumed to have
 *   happened above: a returning database pins its cursor on a later unfinished row, so the incremental scan
 *   never collects the winner (its update sits below the cursor), no dirty day rebuilds it, and skipping it
 *   here would strand the older retained copy beside -- instead of replacing -- the newer one indefinitely.
 *   An unfinished winning copy never upserts (only finished rows are retained, as in the normal path). A
 *   winner upsert is not a loser debit: the ledger is neither consulted nor marked for it.
 * - An id with NO retained entry whose best copy is finished is retained the same way (the normal path's
 *   entry-into-retention mechanics): on a seeded winner day it consumes the remainder share it represents,
 *   exactly as a newly entering winner does in the rebuild, so retaining it does not duplicate that share;
 *   an unseeded winner day is seeded here (a saved aggregate minus the retained-before base, an unsaved day
 *   empty) so its aggregate rebuilds in this pass. Without this a below-cursor new id in a returning
 *   database would otherwise never be collected at all.
 * - Only when the best copy LOSES to the retained entry is it consumed as a loser, and only for ids whose
 *   one loser debit has not been taken (`opencodeDebitedIds` has no entry for the id): the eligible loser
 *   copies visible in this database (see `eligibleLoserEvent`: finished, snapshot-eligible through this
 *   database itself, completed at or under its snapshot cursor, in a bucket other than the retained
 *   winner's), narrowed by the counted-copy gate (`countedGatedCopies`: with Seen evidence only the counted
 *   copy may debit, and none may when the winner is the counted copy), are picked one per id by the existing
 *   pick order, and that copy's amount is debited from the seeded remainder of its day/model bucket via
 *   `subtractContribution` (tokens and counts clamped at zero, a negative money remainder left untouched
 *   exactly as at seeding), the id is marked in the ledger whatever the clamp outcome, and every affected
 *   day's aggregate is rebuilt from its retained messages plus remainder. A loser day with no remainder key
 *   yet is skipped unmarked: that day is unseeded, and the rebuild's seeding trigger (an eligible loser
 *   copy for a retained winner seeds its day in the same pass) is the path that debits it, marking the
 *   ledger there.
 *
 * This is the consumption path for retained-before ids the seeded-day consumption loop in the rebuild
 * cannot reach: when the loser database was away while the loser day seeded (its remainder carrying the
 * loser amount as absent remainder) and returns unchanged, the incremental scan never collects the old
 * loser copy (its `time_updated` sits below the retained cursor) and no dirty day ever names it, so
 * without this pass the counted loser would stay duplicated beside the winner indefinitely. Conversely
 * the ledger is what makes flapping safe: a first loser debit taken at seeding (this scan or an earlier
 * one) is recorded, so a different database returning later with another loser copy of the same id in a
 * different bucket containing unrelated absent remainder cannot debit that bucket again.
 *
 * Residual bounds, precisely. A seeded-day duplicate is now consumed except when the loser copy cannot
 * debit at all under the eligibility rules above: its database is outside the snapshot (brand-new or
 * renamed, so never counted by the scanner that saved the aggregates), its completion is invalid or
 * after the snapshot cursor (never counted as finished then), or the database is still away (the
 * remainder amount is then indistinguishable from a genuinely absent row's share, and is consumed when
 * the database returns). It also survives, bounded by the loser amount in its bucket, when a loser copy
 * is inserted backdated into a database that stayed present throughout (never collected incrementally,
 * never a reappearance), when no Seen evidence survives for the id and the counted copy was a different
 * loser copy than the fallback pick (bounded by the greater of the picked and counted amounts across
 * their buckets, as at seeding; with Seen evidence the counted copy is identified by its hour bucket, and
 * a winner-counted or absent counted copy debits nothing, bounded by the loser amount), and -- a
 * same-bucket loser is never picked, its share accounted by the winner alone, bounded by
 * |winner - loser|. A state saved before the ledger existed records no debit, so a debit taken by the
 * pre-ledger code can be taken again on the first post-ledger reappearance, bounded by the loser amount
 * in the bucket it lands on; public pre-retention states took no retention debit at all, so their first
 * debit here is the legitimate seeding one. Brand-new databases (outside the snapshot) are skipped by
 * this pass entirely; their winner copies still retain through the normal scan.
 */
async function consumeReappearedLosers(state: AgentState, dbPaths: string[], countedSeen: Map<number, number>): Promise<void> {
  const seedCursors: Record<string, number> = state.opencodeSeedCursors ?? {}
  const messages = (state.opencodeMessages ??= {})
  const remainder = (state.opencodeRemainder ??= {})
  const ledger = (state.opencodeDebitedIds ??= [])
  const debited = new Set(ledger.filter((v): v is string => typeof v === 'string'))
  const ledgerIndex = new Map(ledger.map((id, index) => [id, index]))
  const foldedSlots = (state.opencodeFoldedMessages ??= [])
  const markDebited = (id: string): void => {
    if (!debited.has(id)) { debited.add(id); ledgerIndex.set(id, ledger.length); ledger.push(id) }
  }
  const affected = new Set<string>()
  // Seeds one upsert-affected day that has no remainder key yet, before the upsert below mutates the
  // retained map: a saved day seeds as its saved aggregate minus the retained-before base for that day (the
  // seeding loop's base, so a genuine same-day update still lands as saved-plus-spread and a moving winner
  // does not subtract itself from its new day), and a day with no saved aggregate seeds empty.
  const seedDayForUpsert = (day: string): boolean => {
    if (Object.prototype.hasOwnProperty.call(remainder, day)) return true
    const saved = state.days.opencode[day]
    if (!saved) { remainder[day] = {}; return false }
    const base = Object.values(messages).filter((m) => m.date === day).map(retainedAsEvent)
    remainder[day] = remainderFromAggregate(saved, base, [])
    return false
  }
  // Upserts a winning finished copy through the normal path's mechanics: the retained entry (if any) is
  // replaced by the copy's fields, both affected days are marked for rebuild, an unseeded affected day is
  // seeded first (see `seedDayForUpsert`), and an id entering retention here consumes its share of a seeded
  // winner day's remainder exactly as the rebuild's winner-consumption loop does (an id that already had a
  // retained entry consumes nothing: its share was accounted when it entered). The ledger is untouched.
  const upsertWinningCopy = (id: string, best: OpencodeRow & { updated: number }, ev: UsageEvent, retainedBefore: OpencodeRetainedMessage | undefined, foldedBefore = false, consume = true): void => {
    seedDayForUpsert(ev.date)
    if (retainedBefore && retainedBefore.date !== ev.date) seedDayForUpsert(retainedBefore.date)
    messages[id] = { date: ev.date, model: ev.model, tokens: { ...ev.tokens }, cost: ev.cost ?? 0, via: ev.via ?? false, updated: Number.isFinite(best.updated) ? best.updated : 0, finished: best.completed !== null }
    if (!retainedBefore && !foldedBefore && consume) {
      const row = remainder[ev.date]?.[ev.model]
      if (row) {
        subtractContribution(row, ev.tokens, 1, ev.cost ?? 0, ev.via ? ev.cost ?? 0 : 0)
        if (rowIsEmpty(row)) delete remainder[ev.date][ev.model]
      }
    }
    if (retainedBefore) affected.add(retainedBefore.date)
    affected.add(ev.date)
  }
  try {
  for (const dbPath of dbPaths) {
    const dbKey = pathKey(dbPath)
    const snapshotCursor = seedCursors[dbKey]
    if (snapshotCursor === undefined || !Number.isFinite(snapshotCursor)) continue
    const rowsById = new Map<string, (OpencodeRow & { updated: number })[]>()
    await withDb(dbPath, OPENCODE_SQLITE_ERROR, (db) => {
      const sql = opencodeSql(tablesOf(db))
      if (!sql) return
      for (const row of db.prepare(sql).all() as (OpencodeRow & { updated: number })[]) {
        if (!Number.isFinite(row.ms) || row.ms <= 0) continue
        const copies = rowsById.get(row.id) ?? []
        copies.push(row)
        rowsById.set(row.id, copies)
      }
    })
    for (const [id, rows] of rowsById) {
      const retained = messages[id]
      let best = rows[0]
      for (const row of rows) if (preferOpencode(row, best)) best = row
      const bestEv = opencodeEvent(best)
      // No retained entry: a finished best copy entering retention here is retained through the same
      // upsert mechanics as a winning copy below. The incremental scan may never have collected it (its
      // update sits below this database's cursor, pinned by an unfinished row), and no dirty day names it,
      // so without this it would be lost forever. An unfinished copy (no event) retains nothing.
      if (!retained) {
        if (!bestEv || best.completed === null) continue
        const index = ledgerIndex.get(id)
        const slot = index === undefined ? null : foldedSlots[index]
        const old = slot && state.opencodeFoldedRows?.[slot[0]]
        if (old) {
          if ((Number.isFinite(best.updated) ? best.updated : 0) <= (slot![1] ?? Number.NEGATIVE_INFINITY)) continue
          const oldDay = remainder[old[0]]
          const oldRow = oldDay?.[old[1]]
          if (oldRow) {
            subtractContribution(oldRow, { input: old[2], cacheRead: old[3], cacheWrite5m: old[4], cacheWrite1h: old[5], output: old[6] }, 1, old[7], old[8] ? old[7] : 0)
            if (rowIsEmpty(oldRow)) delete oldDay[old[1]]
          }
          foldedSlots[index!] = null
          affected.add(old[0])
          upsertWinningCopy(id, best, bestEv, undefined, true)
        } else if (!debited.has(id)) {
          upsertWinningCopy(id, best, bestEv, undefined, false, !!eligibleLoserEvent(best, snapshotCursor) && best.updated <= snapshotCursor)
        }
        continue
      }
      // A copy that wins the preference ordering over the retained entry upserts here: the incremental scan
      // cannot be assumed to have collected it (a below-cursor winner in a returning database adds no dirty
      // day), so skipping it as "already handled above" would strand the older retained copy indefinitely.
      // An unfinished copy never upserts (no event), exactly as in the normal path. The debit ledger gates
      // loser debits only, so a winning copy upserts whatever the ledger holds for the id.
      const retainedFinished = retained.finished ?? true
      const retainedUpdated = typeof retained.updated === 'number' && Number.isFinite(retained.updated) ? retained.updated : Number.NEGATIVE_INFINITY
      const bestFinished = best.completed !== null
      const bestWins = bestFinished !== retainedFinished ? bestFinished : (Number.isFinite(best.updated) ? best.updated : 0) > retainedUpdated
      if (bestWins) {
        if (!bestEv || best.completed === null) continue
        upsertWinningCopy(id, best, bestEv, retained)
        continue
      }
      if (debited.has(id)) continue
      const copies: LoserCopy[] = []
      rows.forEach((row, seq) => {
        const ev = eligibleLoserEvent(row, snapshotCursor)
        if (!ev) return
        if (ev.date === retained.date && ev.model === retained.model) return
        copies.push({ ev, updated: Number.isFinite(row.updated) ? row.updated : 0, finished: row.completed !== null, seq, dbKey, dbRank: 0 })
      })
      // Counted-copy gate (round 9): with Seen evidence for the id, only the counted loser copy may debit
      // (and none may when the retained winner copy is the counted one); without evidence the fallback
      // pick over `copies` decides. The winner hour is the retained copy's own hour when its row is among
      // this database's rows, else unknown (the winner row lives in another database).
      const winnerHour = matchingCopyHour(rows.flatMap((row) => { const ev = opencodeEvent(row); return ev ? [{ ev, updated: Number.isFinite(row.updated) ? row.updated : 0 }] : [] }), retained)
      const picked = pickLoserCopies(countedGatedCopies(countedSeen, state, id, winnerHour, copies))
      if (!picked.length) continue
      const ev = picked[0].ev
      const dayRemainder = remainder[ev.date]
      if (!dayRemainder) continue
      const row = dayRemainder[ev.model]
      if (row) {
        subtractContribution(row, ev.tokens, 1, ev.cost ?? 0, ev.via ? ev.cost ?? 0 : 0)
        if (rowIsEmpty(row)) delete dayRemainder[ev.model]
      }
      // Marked whatever the clamp outcome (including a missing model row on a seeded day): this was the
      // id's one debit, and a later flapping database must not take another in a different bucket.
      markDebited(id)
      affected.add(ev.date)
    }
    await yieldNow()
  }
  } finally {
    // Rebuild even when a later reappeared database throws: earlier databases in this pass have already
    // debited remainders, marked the ledger and upserted winning copies into the retained map, so leaving
    // their days stale would keep the duplicate (or the older retained copy) in the aggregates until the
    // day next dirties (and the ledger would then skip the debit retry).
    for (const day of affected) rebuildDayAggregate(state, day)
  }
}

/**
 * Rebuilds each dirty UTC day from the retained per-message contributions, deduplicating message ids across
 * channel databases first. A present finished row upserts its id only when it wins the preference ordering
 * against the retained entry (finished over unfinished, then newest `time_updated`): a changed message with a
 * newer update replaces its own contribution in either direction, including a lower cost, and replaying the
 * cursor row (an equal update) leaves the same values, so neither is counted twice. A stale copy that loses
 * leaves the retained entry -- including its day -- untouched, and both the retained and candidate days are
 * recomputed below, so no phantom total persists on the losing day and the retained day rebuilds from the
 * retained map even when the winner's day was outside this scan's dirty window. An id absent from the present
 * databases -- its row deleted, its database renamed away -- keeps its last contribution, so recorded spend is
 * never erased by a missing source, as with the JSONL agents.
 *
 * A day first rebuilt from a state saved before retention has an aggregate but no per-message record. Seeding
 * it stores the winning present rows (cross-database copies already resolved newest-wins above) and carries the
 * rest of its saved aggregate as a per-day remainder (see `remainderFromAggregate`), so migration never drops
 * the day below that aggregate merely because rows were already absent; a day never rebuilt keeps its aggregate
 * untouched. The seeding subtraction is per day/model bucket -- saved minus the base messages (already
 * retained for the day, else the winning present rows) minus at most one picked losing copy per id
 * across all buckets (see `pickLoserCopies`), in the rounded space `addEvent` adds in and in the rebuild's
 * own order for that bucket, with only the money remainder allowed to go signed within its rounding bound -- because
 * the saved aggregate counted exactly one copy per id and a counted copy that is now the loser must not
 * survive beside the winner (see the loser-copy construction below for which ids are eligible). Seeding is
 * one shared computation for the repair migration and for a day seeded lazily long after it: the repair
 * flag only guards the wholly-missing day below. The one-time repair migration (`repairMigration`, for a
 * state saved by a version that never set the flag) seeds a newly rebuilt day the same way: preserving the saved
 * total also preserves any replay inflation already in it, rather than deflating the day to whatever rows are
 * visible now -- the accepted trade-off for never losing the spend of a database absent at upgrade. A wholly
 * missing day there (no winning present, retained or seeded-loser finished row in any present database) is still
 * left untouched and unseeded. On an already-seeded day a genuinely new id adds its full contribution.
 * A snapshot-era id whose previous amount may be in the unidentified migration remainder consumes that
 * share. A folded id replaces its recorded contribution; an already retained id replaces its detail.
 *
 * The rounds 6-10 guards bound that seeding. Loser-debit eligibility: a losing copy subtracts only when its
 * database is in the persisted snapshot AND it was already finished at public accounting -- any non-null
 * `time_completed` is finished for `opencodeEvent`, so eligibility is stricter: the raw value is a finite
 * number greater than zero at or under that database's snapshot cursor (`opencodeSeedCursors`, captured at scan
 * entry -- see `scanAgents`); a completion of 0 (JSON false extracts as numeric 0), a negative or
 * non-finite value, or a string (finished for `opencodeEvent`, but not a valid finished-at-accounting
 * time here) never debits, and no string is coerced to a number to become eligible -- because the saved aggregate counted one copy per id only
 * among the copies finished in the known databases when it was saved; filtering happens before the
 * per-id pick, and winner retention is never gated (a finished-later copy can still win retention while
 * its loser siblings are judged per copy). Two further guards bound the debit: the counted-copy gate
 * (`countedGatedCopies`, round 9) narrows the eligible copies by the live Seen map -- with
 * evidence, only the Seen-counted copy may debit and a winner-counted id debits nothing (without evidence
 * the fallback pick below decides, bounded by the greater of picked and counted amounts across their
 * buckets, see `pickLoserCopies`) -- and the persisted debit ledger the round-10 guard below consults
 * (`opencodeDebitedIds`, the exact id strings whose one loser debit has been taken in any path) is
 * the authority on taking a debit a second time, in this rebuild and in the reappearance pass
 * alike; the documented residual bounds are one loser amount in its bucket for a backdated loser inserted
 * after public accounting into a snapshot database with a valid completed time at or under the cursor,
 * and the fallback-pick bound above. A loser amount left in a seeded remainder while its database
 * is away is consumed when that database reappears (see `consumeReappearedLosers`), so a seeded-day
 * duplicate persists only in the documented ineligible-loser cases there. And candidate
 * scope: while any saved day remains unseeded, or during the repair
 * migration, candidates are ALL rows in the present databases (no cursor, no dirty-day window), so a
 * below-cursor winner on an unsaved day is retained and seeded in the same pass; the incremental path
 * resumes once every saved day at a rebuild's entry has a remainder key. The rebuild runs whenever an
 * unseeded saved day remains, not only on a dirty scan (a scan whose cursor rows are all unfinished adds
 * no dirty day), with the unseeded days among its dates; a saved day collected only that way -- not dirty,
 * no winner or retained entry on it -- still seeds lazily when its own day becomes dirty, unless an
 * eligible loser copy for a winner newly seeded in that rebuild, or retained before it and not yet in
 * the debit ledger (see the guard below), lands on it, in which case that copy seeds the day in this same full-scan
 * pass (its remainder key is created, clamped, so the full-scan phase terminates for that day);
 * ineligible loser copies (a database outside the snapshot, a completion after the snapshot cursor, or
 * an invalid completion) never trigger that seeding. A wholly
 * missing day stays unseeded for a later scan. A rebuilt bucket row that ends
 * all-zero is dropped (see the rebuild loop), never a phantom day.
 *
 * Retention lives as long as the OpenCode day aggregates: those days are never age-pruned today, so retained
 * messages and remainders are not either (`prune` mirrors that horizon; `forgetAgent` drops both, and the
 * debit ledger with them).
 *
 * This path deliberately does not dedupe through Seen (or addOnce). Its identity is the message-id map across
 * databases, and it deletes a dirty day before re-adding it, so it is idempotent even after Seen's 72-hour horizon
 * has dropped a hash. Adding it to the addOnce path would bring back the replay double count this rebuild fixed.
 */
async function rebuildOpencodeDays(state: AgentState, dbPaths: string[], days: Set<string>, repairMigration: boolean, countedSeen: Map<number, number>): Promise<void> {
  const savedDaysAtEntry = new Set(Object.keys(state.days.opencode))
  // Loser-debit eligibility: the snapshot cursors persisted on the state (captured in `scanAgents` at scan
  // entry). A state reaching here without one, or a database with no usable entry in it, keeps no loser
  // debits at all -- the conservative side, since an unknown-eligibility copy must never erase another
  // row's remainder.
  const seedCursors: Record<string, number> = state.opencodeSeedCursors ?? {}
  // The rebuild's dates are the dirty days plus every still-unseeded saved day, so the seeding path runs on
  // a scan whose only cursor rows are unfinished (no dirty day at all) as surely as on the repair pass.
  // `days` itself stays the true dirty set: the seeding loop below still defers a saved day that this scan
  // did not dirty and that holds no winner or retained entry and no eligible loser copy, and a wholly
  // missing day stays unseeded for the next scan to retry (no scan loops on it here).
  const seededAtEntry = new Set(Object.keys(state.opencodeRemainder ?? {}))
  const unseededSavedDays = [...savedDaysAtEntry].filter((d) => !seededAtEntry.has(d))
  const dates = [...new Set([...days, ...unseededSavedDays])].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
  if (!dates.length) return
  const starts = dates.map((d) => Date.parse(d + 'T00:00:00Z')).filter((n) => Number.isFinite(n))
  if (!starts.length) return
  const from = Math.min(...starts)
  const to = Math.max(...starts) + 86_400_000
  // Seeding-phase candidate scope (round 6): while any saved day is still unseeded (no remainder key for
  // it), or during the repair migration, candidate collection below considers ALL rows in the present
  // databases -- no cursor bound and no dirty-day window -- so a winner whose day was never saved is
  // retained even when the public cursor of its own database already sits ahead of it (the anchor whose
  // later update moved that cursor). The phase ends, and the incremental cursor+window path below
  // resumes, once every day saved at a rebuild's entry has a remainder key; a wholly missing saved day
  // (its database away at repair, left unseeded) keeps the phase alive until that day itself seeds, but
  // its own seeding still waits for its day to be dirty, for a winner or retained entry to land on it, for
  // an eligible loser copy of a winner newly seeded in that rebuild or retained before it to land on it
  // (rounds 8-9, see the seeding loop), or for the repair pass; an ineligible loser copy alone never seeds
  // it ahead of the lazy step.
  const fullScan = repairMigration || unseededSavedDays.length > 0
  // Deduplicate message ids across channel databases first. The old Seen map deduped across databases
  // regardless of day, so keeping that behavior avoids counting a copied row twice when two databases
  // timestamp it differently.
  const byId = new Map<string, OpencodeRow & { updated: number }>()
  // Every visible copy per id, not just the winner: migration seeding needs the losing copies too (below).
  // `seq` is the copy's position in database iteration order, the last tiebreak of the loser pick, and
  // `dbRank` is its database's position in that same sorted order, the loser pick's first criterion.
  // `dbKey` is the copy's database pathKey, the key the eligibility snapshot is made of.
  const allRowsById = new Map<string, { row: OpencodeRow & { updated: number }; seq: number; dbKey: string; dbRank: number }[]>()
  let copySeq = 0
  let dbRank = 0
  for (const dbPath of dbPaths) {
    const dbKey = pathKey(dbPath)
    const copyDbRank = dbRank++
    await withDb(dbPath, OPENCODE_SQLITE_ERROR, (db) => {
      const sql = fullScan ? opencodeSql(tablesOf(db)) : opencodeSql(tablesOf(db), true)
      if (!sql) return
      const rows = (fullScan ? db.prepare(sql).all() : db.prepare(sql).all(from, to)) as (OpencodeRow & { updated: number })[]
      for (const row of rows) {
        if (!Number.isFinite(row.ms) || row.ms <= 0) continue
        const day = new Date(row.ms).toISOString().slice(0, 10)
        if (!fullScan && !days.has(day)) continue
        const copies = allRowsById.get(row.id) ?? []
        copies.push({ row, seq: copySeq++, dbKey, dbRank: copyDbRank })
        allRowsById.set(row.id, copies)
        const prev = byId.get(row.id)
        if (!prev || preferOpencode(row, prev)) byId.set(row.id, row)
      }
    })
  }
  const present = new Map<string, PresentOpencode>()
  for (const [id, row] of byId) {
    const ev = opencodeEvent(row)
    if (ev) present.set(id, { ev, updated: Number.isFinite(row.updated) ? row.updated : 0, finished: row.completed !== null })
  }
  // Everything below mutates retained state, so it runs only after every database has been read.
  const messages = (state.opencodeMessages ??= {})
  const foldedSlots = (state.opencodeFoldedMessages ??= [])
  const folded = new Map<string, { row: OpencodeFoldedRow; updated: number | null; index: number }>()
  for (const [index, id] of (state.opencodeDebitedIds ?? []).entries()) {
    const slot = foldedSlots[index]
    const row = slot && state.opencodeFoldedRows?.[slot[0]]
    if (row) folded.set(id, { row, updated: slot![1], index })
  }
  const remainder = (state.opencodeRemainder ??= {})
  const seededBefore = new Set(Object.keys(remainder))
  const asEvent = retainedAsEvent
  // The persisted debit ledger (round 10): the exact id strings whose one loser debit has already been
  // taken, in any rebuild or in the reappearance pass. It is the authority every loser debit below consults
  // (and marks) -- the remainder-key state the round-9 guard reused cannot prove a debit was not already
  // taken in another bucket once databases flap, so it no longer decides. Absent in a pre-ledger state:
  // treated as empty here and persisted from this rebuild on. Entries are id strings, not `hash32` values:
  // two distinct ids colliding under that hash must each keep their own one debit.
  const debitedIds = (state.opencodeDebitedIds ??= [])
  const debited = new Set(debitedIds.filter((v): v is string => typeof v === 'string'))
  const markDebited = (id: string): void => {
    if (!debited.has(id)) { debited.add(id); debitedIds.push(id) }
  }
  // A present copy replaces a retained entry only when it wins the preference ordering against it -- finished
  // over unfinished, then newest `time_updated` (the row ordering above) -- so a stale copy in another
  // database, possibly the only copy inside this scan's dirty-day window, cannot overwrite the newer retained
  // version. A genuinely newer update wins in both directions, including a lower recalculated cost. An entry
  // saved before `updated` existed reads as the oldest possible update (and finished, the only kind ever
  // retained), so the next present copy replaces it rather than crashing on the missing field.
  const winsOverRetained = (candidate: PresentOpencode, retained: OpencodeRetainedMessage | undefined): boolean => {
    if (!retained) return true
    const retainedFinished = retained.finished ?? true
    if (candidate.finished !== retainedFinished) return candidate.finished
    const retainedUpdated = typeof retained.updated === 'number' && Number.isFinite(retained.updated) ? retained.updated : Number.NEGATIVE_INFINITY
    return candidate.updated > retainedUpdated
  }
  const winning = new Map<string, PresentOpencode>()
  for (const [id, candidate] of present) {
    const prior = folded.get(id)
    if (prior) {
      if (candidate.updated > (prior.updated ?? Number.NEGATIVE_INFINITY)) winning.set(id, candidate)
    } else if (messages[id]) {
      if (winsOverRetained(candidate, messages[id])) winning.set(id, candidate)
    } else if (!debited.has(id)) {
      // Old compacted states have a debit-ledger id but no contribution record. Its unchanged return
      // cannot be added safely, and the prior amount of a changed return is irrecoverable.
      winning.set(id, candidate)
    }
  }
  const existedBefore = new Map<string, string>()
  for (const id of present.keys()) {
    const m = messages[id]
    if (m) existedBefore.set(id, m.date)
  }
  const foldedBefore = new Map<string, { row: OpencodeFoldedRow; index: number }>()
  for (const id of winning.keys()) {
    const prior = folded.get(id)
    if (prior) foldedBefore.set(id, prior)
  }
  // Ids seeded in this rebuild: winning entries entering retention for the first time. Their losing copies
  // are the ones an already-seeded day's remainder may be carrying (see the consumption loop below: that
  // loop runs on every rebuild where a picked loser is collected, and the debit ledger above -- not this
  // set -- is what makes its debit one-time rather than a repeated eating of a true remainder. This set
  // still gates the late-seed trigger below, where only a newly seeded or retained-before winner counts).
  const seededIds = new Set<string>()
  for (const id of winning.keys()) if (!existedBefore.has(id)) seededIds.add(id)
  // The picked losing copies per id, against the id's effective winner: the winning candidate when there
  // is one, else the retained entry the candidate lost to (every visible copy in the window is then a
  // loser, including the candidate copy itself when the winner's row is outside the window). A copy in
  // the winner's own day+model bucket is never picked: in the same bucket the saved aggregate counted
  // exactly one copy (winner or loser, unknown), so subtracting both would double-subtract that id and
  // erase unrelated absent rows sharing the bucket -- same-bucket losers get winner-only subtraction, the
  // remainder being saved-minus-winner, exact when the counted copy was the winner and bounded by
  // |winner-loser| when it was the loser (never below the winner alone, beyond the rounding bound).
  // `pickLoserCopies` then keeps at most one copy per id across all remaining buckets (the earliest
  // database's eligible copy), since the saved aggregate counted the id once however many databases now
  // show a losing copy of it and whatever buckets those copies sit in. Both subtraction sites consume
  // that single pick: the seeding loop below, and the already-seeded-day consumption loop, which debits
  // a collected pick for any id not yet in the debit ledger and marks it there, so the debit happens
  // exactly once however often later rebuilds re-collect the copy. An unfinished copy has no event and
  // was never counted, so it cannot be a picked loser.
  //
  // Counted-copy gate (round 9, `countedGatedCopies`): before that pick, the eligible different-bucket
  // copies are narrowed by the live Seen map. With Seen evidence for the id, only a loser copy in
  // the counted hour bucket may debit, and none may when the winner copy itself is in that bucket (the
  // public scanner counted the winner, so the loser was never in the saved aggregate and debiting it would
  // erase an unrelated absent share of its bucket); when no visible copy matches the counted hour, the
  // counted copy is absent and nothing debits. The gate feeds both subtraction sites below through the one
  // `loserCopiesById` pick set; the late-seed trigger below stays eligibility-based (a gated-out copy can
  // still seed its day, whose remainder then simply preserves the saved aggregate with no debit for it).
  // Without Seen evidence the copies pass through ungated and the earliest-database fallback pick decides.
  //
  // Seeding an unseeded day uses these picks for every present id, newly seeded or already retained
  // (subject to the ledger guard below). That
  // is the one-time-per-day transition, so the eligibility the repair migration relied on -- the id enters
  // retention in this rebuild, beside its visible loser -- and the lazy case converge: a day left unseeded
  // at repair (its database away, the winner retained on another day in the meantime) seeds later with the
  // loser copy visible and the candidate losing to the retained winner, and the pick is that candidate
  // copy itself, subtracted exactly as at repair seeding. During the seeding phase the candidate scope is
  // the whole present databases, so no loser is missed for window reasons there; after the phase ends a
  // loser outside the dirty window (P5i-return geometry) may still be missed at a lazy seeding in this
  // rebuild, and -- when its database reappears in that scan -- the reappearance consumption pass debits
  // it from the seeded remainder instead; a loser in a database present throughout that no later rebuild
  // collects still leaves its amount in the remainder, bounded by that loser amount. In the migration
  // every saved day is dirty so all losers are visible there.
  const loserCopiesById = new Map<string, LoserCopy[]>()
  // Days holding an eligible loser copy (the eligibility predicate below, before the per-id pick) for an
  // id whose winner is newly seeded in this rebuild OR was retained before it, in a bucket other than
  // that winner's, subject to the ledger guard in the loop below. Such a day seeds in this
  // full-scan pass even when nothing dirty, winning or retained lands on it (the round-8 late-seed
  // trigger in the seeding loop, extended in round 9 to a retained-earlier winner whose loser copy
  // becomes visible only in a later scan): the winner's one loser debit seeds this day in the same pass
  // instead of leaving the counted loser duplicated beside the winner until some unrelated dirty event
  // on that day. A day whose only loser copies are ineligible does not seed on their account. Seeding a
  // day on a non-picked eligible copy debits nothing extra for it -- the per-id pick in the loop below
  // still allows only one debit per id -- it merely creates that day's clamped remainder key now instead
  // of leaving the saved aggregate untouched and the full-scan phase repeating.
  const eligibleLoserDays = new Set<string>()
  for (const id of present.keys()) {
    const retained = messages[id]
    const winnerEv = winning.get(id)?.ev ?? (retained ? asEvent(retained) : null)
    if (!winnerEv) continue
    const candidateRow = byId.get(id)
    const copies: LoserCopy[] = []
    for (const { row, seq, dbKey, dbRank } of allRowsById.get(id) ?? []) {
      if (winning.has(id) && row === candidateRow) continue
      // Eligibility (rounds 6-10, `eligibleLoserEvent`): a loser copy debits a remainder only if its database was known to the
      // scanner that saved the aggregates (the persisted snapshot) AND the copy was already finished at
      // that accounting. `opencodeEvent` treats ANY non-null `completed` as finished -- including 0 and
      // strings -- so eligibility is stricter than finished: the raw extracted `completed` value (ms, the
      // same clock as the cursor, never a number coerced out of a string) must be a finite number greater
      // than zero at or under the snapshot cursor packed for its database. A completion of 0 (JSON false
      // extracts as numeric 0 in SQLite), a negative or non-finite value, or any string is finished for
      // `opencodeEvent` but was not a finished time at public accounting here and never debits; a
      // legitimately finished copy's small positive completion (created + 900 ms in the fixtures) stays
      // eligible. A copy in a known database that finished only later (completed past the packed cursor,
      // at the same or an older update) was never counted, so it must not debit either; only a null
      // `completed` is unfinished for `opencodeEvent` (hence no event below), and it never debits.
      // Filtering BEFORE the per-id pick matters: when an eligible and an ineligible copy share a
      // bucket, the pick must choose among the eligible copies, or an ineligible newest copy would win the
      // pick and suppress the one legitimate debit. Winner retention above is unaffected and ungated -- an
      // unknown database's (or a finished-later copy's) winner is still retained by preference among ALL
      // copies, it simply never debits another bucket; a finished-later copy can still win retention while
      // its loser siblings are judged per copy here. Both loser-subtraction sites consume these picks: the
      // seeding loop for unseeded days and the seeded-day consumption loop, each ledger-gated below.
      const ev = eligibleLoserEvent(row, seedCursors[dbKey])
      if (!ev) continue
      copies.push({ ev, updated: Number.isFinite(row.updated) ? row.updated : 0, finished: row.completed !== null, seq, dbKey, dbRank })
    }
    const differentBucket = copies.filter((c) => !(c.ev.date === winnerEv.date && c.ev.model === winnerEv.model))
    // Round-10 debit-once guard, keyed on the persisted ledger: an id's one loser debit is taken exactly
    // once -- in the seeding loop at a day's first seeding, in the seeded-day consumption loop below, or
    // in the reappearance consumption pass -- and whichever path takes it marks the ledger, so no later
    // path or flapping database takes it again in another bucket. An id already in the ledger has its
    // pick and its late-seed trigger suppressed entirely here; an id not in it (newly seeded, retained
    // before this rebuild with the debit still untaken, or a pre-ledger state read as empty) may debit
    // through any of those paths. This replaces the round-9 remainder-key guard, which suppressed a
    // retained-before id's legitimate first debit on an already-seeded day merely because that day had a
    // remainder key, leaving the counted loser duplicated beside the winner indefinitely.
    if (debited.has(id)) continue
    // The winner copy's hour bucket: the winning candidate's own creation hour when there is one, else the
    // retained copy's hour when its row is among the visible copies (the retained entry itself stores no
    // creation time), else unknown -- the counted-copy gate then judges only the loser side.
    const winnerHour = winning.has(id)
      ? Math.floor(winnerEv.t / SEEN_HOUR_MS)
      : retained
        ? matchingCopyHour((allRowsById.get(id) ?? []).flatMap(({ row }) => { const ev = opencodeEvent(row); return ev ? [{ ev, updated: Number.isFinite(row.updated) ? row.updated : 0 }] : [] }), retained)
        : undefined
    const gated = countedGatedCopies(countedSeen, state, id, winnerHour, differentBucket)
    if (seededIds.has(id) || existedBefore.has(id)) for (const copy of differentBucket) eligibleLoserDays.add(copy.ev.date)
    const picked = pickLoserCopies(gated)
    if (picked.length) loserCopiesById.set(id, picked)
  }
  const loserByDay = new Map<string, { id: string; ev: UsageEvent; seq: number }[]>()
  for (const [id, picked] of loserCopiesById) {
    for (const copy of picked) {
      const group = loserByDay.get(copy.ev.date) ?? []
      group.push({ id, ev: copy.ev, seq: copy.seq })
      loserByDay.set(copy.ev.date, group)
    }
  }
  // The entries a seeding subtraction may count are the winning ones actually entering retention, grouped by
  // the day they land on; a losing copy never enters its candidate day's retained set. Entries carry their
  // message id so the seeding loop can keep one subtrahend per id and bucket across base and loser events.
  const presentByDay = new Map<string, { id: string; ev: UsageEvent }[]>()
  for (const [id, { ev }] of winning) {
    const group = presentByDay.get(ev.date) ?? []
    group.push({ id, ev })
    presentByDay.set(ev.date, group)
  }
  // Both days of every considered candidate -- win or lose -- are recomputed when they differ: the candidate
  // day is already in `dates`, and the retained day joins it here, so the losing day drops any phantom total
  // and the retained day is rebuilt from the retained map even though its winning row was outside the window.
  const recompute = new Set(dates)
  for (const [id, candidate] of present) {
    const before = existedBefore.get(id)
    if (before !== undefined && before !== candidate.ev.date) recompute.add(before)
  }
  for (const entry of foldedBefore.values()) recompute.add(entry.row[0])
  // In a full-scan seeding rebuild, winners and picked losers outside the dirty window join the recompute
  // set too: a winner on an unsaved day must seed and rebuild its new day aggregate in this same pass, and
  // a picked loser on a saved day outside the window must debit that day when it seeds. (A saved day
  // reached only this way -- not dirty, not the repair pass, and holding no eligible loser copy for a
  // newly seeded or retained-earlier winner -- is still not seeded here; see the loop.)
  if (fullScan) {
    for (const { ev } of present.values()) recompute.add(ev.date)
    for (const picked of loserCopiesById.values()) for (const copy of picked) recompute.add(copy.ev.date)
    for (const day of eligibleLoserDays) recompute.add(day)
  }
  const retainedBeforeByDay = new Map<string, { id: string; ev: UsageEvent }[]>()
  for (const [id, m] of Object.entries(messages)) {
    if (!recompute.has(m.date)) continue
    const group = retainedBeforeByDay.get(m.date) ?? []
    group.push({ id, ev: asEvent(m) })
    retainedBeforeByDay.set(m.date, group)
  }
  // The order the retained map will have after this rebuild's upserts (existing ids keep their position,
  // winning new ids append in winning order -- the same order the rebuild below adds retained days in).
  // Seeding folds its base messages in this order so the seeded subtraction is exactly the arithmetic the
  // rebuild uses to add them back, bucket by bucket, whatever order the databases were scanned in.
  const rebuildOrder = new Map<string, number>()
  for (const id of Object.keys(messages)) rebuildOrder.set(id, rebuildOrder.size)
  for (const id of winning.keys()) if (!rebuildOrder.has(id)) rebuildOrder.set(id, rebuildOrder.size)
  // Seed each not-yet-seeded day being rebuilt: carry the unaccounted part of its saved aggregate as its
  // remainder -- per day/model bucket, the saved aggregate minus the base messages minus the picked losing
  // copies landing on the day (`loserByDay`) -- so the rebuild never drops the day below the total the
  // saved state carried merely because a source was already absent, and never keeps a counted losing copy
  // beside its winner either. This is the single seeding computation both paths call: the repair migration
  // (every saved day dirty) and a lazy seeding long after it go through this loop with this subtraction
  // set (`remainderFromAggregate` documents the signed, rounding-bounded money remainder). Preserving the
  // saved total also preserves any replay inflation already in it, rather than deflating the day to the
  // visible rows, which is the accepted trade-off for never losing an absent database's spend at upgrade.
  // The repair flag's one remaining difference is a wholly missing day -- no winning present, retained or
  // eligible-loser copy -- which stays untouched and unseeded, as it did before; a day holding only a losing
  // copy is not wholly missing, and seeding it is what clears the counted loser from beside the winner on
  // another day. The base set is the day's already retained messages when it has any (its remainder field
  // alone was lost), else the winning present rows resolved above, folded in rebuild order; a picked loser
  // for an id already subtracted as a base message in the same bucket is skipped, so no id is debited twice
  // in one bucket across the two sets. Losers fold after the base, in database iteration order.
  for (const day of recompute) {
    if (seededBefore.has(day)) continue
    if (repairMigration && !presentByDay.has(day) && !retainedBeforeByDay.has(day) && !eligibleLoserDays.has(day)) continue
    // A saved day reached only through full-scan candidate collection -- not dirty itself and not the
    // repair pass -- is not seeded yet on that account alone: its saved aggregate stays untouched and
    // unseeded until its own day is dirty (the lazy step) rather than seeding it from a copy a cursor
    // still hides -- unless an eligible loser copy for a winner newly seeded in this rebuild, or retained
    // before it and passing the ledger guard in the loser loop, lands on it in this full-scan pass,
    // which seeds it now (rounds 8-10): the winner's one debit then happens at this day's first seeding,
    // its remainder key is created clamped, and the full-scan phase terminates for the day instead of
    // repeating while the counted loser sits duplicated beside the winner. An ineligible loser copy
    // never triggers this. Full-scan collection in the meantime only retains winners on unsaved days
    // (seeded here: no saved aggregate to preserve, remainder empty) and retained days joining the
    // recompute.
    if (!repairMigration && !days.has(day) && savedDaysAtEntry.has(day) && !presentByDay.has(day) && !retainedBeforeByDay.has(day) && !eligibleLoserDays.has(day)) continue
    if (!repairMigration && !days.has(day) && !savedDaysAtEntry.has(day) && !presentByDay.has(day) && !retainedBeforeByDay.has(day)) continue
    const base = retainedBeforeByDay.get(day) ?? presentByDay.get(day) ?? []
    const baseKeys = new Set(base.map((e) => `${e.id}\0${e.ev.model}`))
    const losers = (loserByDay.get(day) ?? [])
      .filter((e) => !baseKeys.has(`${e.id}\0${e.ev.model}`))
      .sort((a, b) => a.seq - b.seq)
    const orderedBase = [...base].sort((a, b) => (rebuildOrder.get(a.id) ?? 0) - (rebuildOrder.get(b.id) ?? 0))
    remainder[day] = remainderFromAggregate(state.days.opencode[day], orderedBase.map((e) => e.ev), losers.map((e) => e.ev))
    // Ledger: a picked loser actually subtracted in that seeding fold has taken the id's one debit,
    // whatever the clamp outcome, and is marked so no later path or flapping database debits it again.
    // `remainderFromAggregate` subtracts a loser only against a row of the saved aggregate, so marking
    // follows exactly those subtractions: an unsaved day (no aggregate to debit) marks nothing, and its
    // remainder is empty by construction.
    for (const loser of losers) if (state.days.opencode[day]?.[loser.ev.model]) markDebited(loser.id)
  }
  // A changed folded id replaces the exact contribution saved at compaction. Remove that contribution
  // from its old day's remainder before the new winning version enters retention.
  for (const [id, entry] of foldedBefore) {
    const old = entry.row
    const dayRemainder = remainder[old[0]]
    const row = dayRemainder?.[old[1]]
    if (row) {
      subtractContribution(row, { input: old[2], cacheRead: old[3], cacheWrite5m: old[4], cacheWrite1h: old[5], output: old[6] }, 1, old[7], old[8] ? old[7] : 0)
      if (rowIsEmpty(row)) delete dayRemainder[old[1]]
    }
    foldedSlots[entry.index] = null
  }
  // An id entering retention on an already-seeded day consumes the remainder share it represents. This
  // is the winner's own share, not a loser debit, so it neither consults nor marks the ledger: the id's
  // one loser debit (a different bucket's counted copy) remains available to the paths below and to the
  // reappearance consumption pass.
  for (const [id, candidate] of winning) {
    const ev = candidate.ev
    if (existedBefore.has(id) || foldedBefore.has(id) || !seededBefore.has(ev.date)) continue
    // Ordinary ingestion adds a genuinely new id. Only a pre-retention snapshot can carry an
    // unidentified prior contribution for this id; a row already finished and updated by that
    // snapshot cursor is conservatively treated as its returning historical copy.
    const source = (allRowsById.get(id) ?? []).find((copy) => copy.row === byId.get(id))
    if (!source || !eligibleLoserEvent(source.row, seedCursors[source.dbKey]) || source.row.updated > seedCursors[source.dbKey]) continue
    const dayRemainder = remainder[ev.date]
    const row = dayRemainder?.[ev.model]
    if (!row) continue
    subtractContribution(row, ev.tokens, 1, ev.cost ?? 0, ev.via ? ev.cost ?? 0 : 0)
    if (rowIsEmpty(row)) delete dayRemainder[ev.model]
  }
  // The same consumption for picked losing copies landing on an already-seeded day: the remainder there
  // may be carrying the counted loser copy, which must not survive beside the winner. Losers on days
  // seeded above were already subtracted (and ledger-marked) there, so this covers only `seededBefore`
  // days. The copies are the same single per-id picks the seeding loop used (a same-bucket loser was
  // already unpicked there, the winner consumption above accounting for the one counted copy). Unlike
  // the pre-ledger loop this is not limited to ids entering retention in this rebuild: the ledger is
  // consulted and marked here, so a retained-before id whose debit is still untaken debits on the first
  // rebuild that collects its picked loser, and no later rebuild or flapping database debits it again.
  // (A loser copy this rebuild's window never collects is left to the reappearance consumption pass.)
  for (const [id, picked] of loserCopiesById) {
    if (debited.has(id)) continue
    for (const copy of picked) {
      const ev = copy.ev
      if (!seededBefore.has(ev.date)) continue
      const dayRemainder = remainder[ev.date]
      const row = dayRemainder?.[ev.model]
      if (row) {
        subtractContribution(row, ev.tokens, 1, ev.cost ?? 0, ev.via ? ev.cost ?? 0 : 0)
        if (rowIsEmpty(row)) delete dayRemainder[ev.model]
      }
      // Marked whatever the clamp outcome (including a model row the seeded remainder no longer holds):
      // the pick was collected against a seeded remainder, and this was the id's one debit.
      markDebited(id)
    }
  }
  // Only winning candidates upsert: a losing older copy leaves the retained entry, updated included, untouched.
  for (const [id, candidate] of winning) {
    const ev = candidate.ev
    messages[id] = { date: ev.date, model: ev.model, tokens: { ...ev.tokens }, cost: ev.cost ?? 0, via: ev.via ?? false, updated: candidate.updated, finished: candidate.finished }
  }
  const retainedByDay = new Map<string, UsageEvent[]>()
  for (const m of Object.values(messages)) {
    if (!recompute.has(m.date)) continue
    const group = retainedByDay.get(m.date) ?? []
    group.push(asEvent(m))
    retainedByDay.set(m.date, group)
  }
  for (const day of recompute) rebuildDayAggregate(state, day, retainedByDay.get(day) ?? [])
}

// ---- Antigravity keeps one SQLite database per conversation ----

/** Antigravity's conversation databases, with a size and time that also move when only the WAL beside one changes. */
export async function antigravityDbs(roots: string[]): Promise<Found[]> {
  const out: Found[] = []
  for (const root of roots) {
    let names: string[]
    try {
      names = (await readdir(root, { withFileTypes: true })).filter((e: { isFile(): boolean; name: string }) => e.isFile() && e.name.endsWith('.db')).map((e: { name: string }) => e.name)
    } catch {
      continue
    }
    for (const name of names) {
      const p = join(root, name)
      try {
        const s = await stat(p)
        let size = s.size, mtimeMs = s.mtimeMs
        try { const w = await stat(p + '-wal'); size += w.size; mtimeMs = Math.max(mtimeMs, w.mtimeMs) } catch { /* no WAL */ }
        out.push({ path: p, size, mtimeMs })
      } catch { /* gone since it was listed */ }
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : 1))
}

const MODEL_STEP = 15

/**
 * Reads the steps added to each changed conversation since its cursor. Only a step's metadata is selected: its
 * time, model and token counts. A response step without token counts yet is still being written, so the cursor
 * stops before it and it is read again next time; once a later step has counts, an earlier one without them is
 * finished and is passed over. Each response is also deduplicated by its id, so a copied conversation counts once.
 */
async function scanAntigravity(state: AgentState, roots: string[], seen: InstanceType<typeof Seen>, minMtime: number): Promise<number> {
  const dbs = await antigravityDbs(roots)
  if (!dbs.length) return 0
  // One check for the whole kind, as before: without node:sqlite no conversation can be read, and the panel is
  // told once through onError rather than once per database.
  if (!(await loadSqlite())) throw new Error(ANTIGRAVITY_SQLITE_ERROR)
  const listed = new Set<string>()
  let touched = 0
  for (const f of dbs) {
    const key = pathKey(f.path)
    listed.add(key)
    const known = state.files[key]
    const sig = `${f.size}:${Math.floor(f.mtimeMs)}`
    if (known ? known.g === sig : f.mtimeMs < minMtime) continue
    const st = fileStateFor(state, 'antigravity', f.path)
    try {
      await withDb(f.path, ANTIGRAVITY_SQLITE_ERROR, (db) => {
        const tables = tablesOf(db)
        if (tables.has('steps')) {
          const models = new Map<number, string>()
          if (tables.has('gen_metadata')) for (const r of db.prepare('SELECT data FROM gen_metadata').all() as { data: Uint8Array | null }[]) for (const [id, name] of antigravityModels(r.data)) models.set(id, name)
          const conversation = f.path.slice(f.path.lastIndexOf('/') + 1).replace(/\.db$/, '')
          const rows = db.prepare('SELECT idx, step_type AS type, metadata FROM steps WHERE idx >= ? ORDER BY idx').all(st.o) as { idx: number; type: number; metadata: Uint8Array | null }[]
          let pending: number | null = null
          let last = st.o - 1
          let added = false
          for (const r of rows) {
            last = r.idx
            const ev = antigravityStep(r.metadata, models, conversation, r.idx)
            if (ev) {
              pending = null
              // The response id (or its conversation and index) is the key: a copied conversation counts once.
              if (addOnce(state, 'antigravity', ev, seen)) added = true
            } else if (r.type === MODEL_STEP && pending === null) pending = r.idx
          }
          st.o = pending ?? last + 1
          if (added) touched++
        }
        st.g = sig
        state.files[key] = st
      })
    } catch {
      /* unreadable for now (being written, say): try again next time */
    }
    await yieldNow()
  }
  pruneMissing(state, 'antigravity', listed)
  return touched
}

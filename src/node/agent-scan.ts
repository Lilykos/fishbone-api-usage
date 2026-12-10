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
import { AGENT_KINDS, KEEP_DAYS, RECENT_WINDOW_MS, Seen, addEvent, addOnce, codexStep, opencodeEvent, parseClaude, parsePi, pathKey, prune, type AgentKind, type AgentState, type FileState, type OpencodeRow, type UsageEvent } from '../core/agents'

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
  const seen = new Seen(state.seen)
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
    const dbs = await opencodeDbs(opts.roots.opencode)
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
    // database once. A day the database no longer has any finished row for is left untouched, so this repairs the
    // source-backed history without silently erasing days whose messages were removed.
    if (migrate) for (const day of Object.keys(state.days.opencode)) dirty.add(day)
    // Cursors are committed only after a successful rebuild, so a read or rebuild failure is retried on the next
    // scan instead of moving past the rows that were not reflected in the aggregate.
    if (!failed) {
      try {
        if (dirty.size) await rebuildOpencodeDays(state, dbs, dirty)
        for (const scan of scans) {
          const f = state.files[scan.key]
          if (f) f.o = scan.next
          else state.files[scan.key] = { k: 'opencode', o: scan.next }
        }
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

/**
 * Replaces the OpenCode aggregate for each dirty UTC day from the database(s), deduplicating message ids across
 * channel databases. Replacing, rather than adding, is what makes the `time_updated >= cursor` query idempotent
 * and lets a changed cost or token count replace its old contribution. A day for which the database returns no
 * finished row is left as it was, so a temporarily unavailable or emptied source cannot silently erase history.
 *
 * This path deliberately does not dedupe through Seen (or addOnce). Its identity is the message-id map across
 * databases, and it deletes a dirty day before re-adding it, so it is idempotent even after Seen's 72-hour horizon
 * has dropped a hash. Adding it to the addOnce path would bring back the replay double count this rebuild fixed.
 */
async function rebuildOpencodeDays(state: AgentState, dbPaths: string[], days: Set<string>): Promise<void> {
  const dates = [...days].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
  if (!dates.length) return
  const starts = dates.map((d) => Date.parse(d + 'T00:00:00Z')).filter((n) => Number.isFinite(n))
  if (!starts.length) return
  const from = Math.min(...starts)
  const to = Math.max(...starts) + 86_400_000
  // Deduplicate message ids across channel databases first, then group the winning rows by their UTC day. The old
  // Seen map deduped across databases regardless of day, so keeping that behavior avoids counting a copied row
  // twice when two databases timestamp it differently.
  const byId = new Map<string, OpencodeRow & { updated: number }>()
  for (const dbPath of dbPaths) {
    await withDb(dbPath, OPENCODE_SQLITE_ERROR, (db) => {
      const sql = opencodeSql(tablesOf(db), true)
      if (!sql) return
      const rows = db.prepare(sql).all(from, to) as (OpencodeRow & { updated: number })[]
      for (const row of rows) {
        if (!Number.isFinite(row.ms) || row.ms <= 0) continue
        const day = new Date(row.ms).toISOString().slice(0, 10)
        if (!days.has(day)) continue
        const prev = byId.get(row.id)
        if (!prev || preferOpencode(row, prev)) byId.set(row.id, row)
      }
    })
  }
  const byDay = new Map<string, Map<string, OpencodeRow & { updated: number }>>()
  for (const [id, row] of byId) {
    const day = new Date(row.ms).toISOString().slice(0, 10)
    let group = byDay.get(day)
    if (!group) { group = new Map(); byDay.set(day, group) }
    group.set(id, row)
  }
  for (const [day, group] of byDay) {
    const finished = [...group.values()].filter((row) => opencodeEvent(row) !== null)
    // No finished row in this day means the source has nothing we can use; keep the accumulated day.
    if (!finished.length) continue
    delete state.days.opencode[day]
    for (const row of finished) {
      const ev = opencodeEvent(row)
      if (ev) addEvent(state, 'opencode', ev)
    }
  }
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

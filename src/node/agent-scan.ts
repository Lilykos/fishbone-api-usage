// Reads the Claude Code and Codex session files on this machine and folds their usage into an AgentState.
// Only token counts, model names, times and Codex's limit reports are taken from a line; message text is never kept.
// Each file is read once and then only from where it ended, so a rescan costs next to nothing.
// @ts-ignore node typings are not shipped with Orca's types
import { open, readdir, stat } from 'node:fs/promises'
// @ts-ignore node typings are not shipped with Orca's types
import { homedir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's types
import { join } from 'node:path'
import { AGENT_KINDS, Seen, addEvent, codexStep, opencodeEvent, parseClaude, parsePi, pathKey, prune, type AgentKind, type AgentState, type FileState, type OpencodeRow } from '../core/agents'

declare const process: { env: Record<string, string | undefined> }
declare const Buffer: any
declare function setImmediate(cb: () => void): void

/** Where each agent keeps its sessions: folders of JSONL files (Claude Code, Codex, OMP), or the folders OpenCode's database is in (or the database itself). */
export interface Roots { claude: string[]; codex: string[]; omp: string[]; opencode: string[] }

/** Where each agent keeps its session files: its default folder, and the folder an environment variable names. */
export function agentRoots(env: Record<string, string | undefined> = process.env, home: string = homedir()): Roots {
  const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const claude = [join(home, '.claude', 'projects'), join(env.XDG_CONFIG_HOME || join(home, '.config'), 'claude', 'projects'), ...list(env.CLAUDE_CONFIG_DIR).map((d) => join(d, 'projects'))]
  const codex = [join(home, '.codex', 'sessions'), ...(env.CODEX_HOME ? [join(env.CODEX_HOME, 'sessions')] : [])]
  const dataHome = env.XDG_DATA_HOME || join(home, '.local', 'share')
  const opencode = [env.OPENCODE_DB && env.OPENCODE_DB !== ':memory:' && env.OPENCODE_DB.startsWith('/') ? env.OPENCODE_DB : join(dataHome, 'opencode')]
  return { claude: [...new Set(claude)], codex: [...new Set(codex)], omp: [join(home, '.omp', 'agent', 'sessions')], opencode }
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
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r))

export interface ScanOptions {
  now: number
  roots: Roots
  /** Which agents to read; both when left out. */
  kinds?: AgentKind[]
  /** Files not seen before are read only when touched within this many days. */
  maxAgeDays?: number
  /** Called every half second or so with the bytes read so far and the bytes to read in all, so the panel can show progress while a long first scan runs. */
  onProgress?: (done: number, total: number) => void | Promise<void>
  /** Called when one agent could not be read at all (OpenCode's database, say), so the panel can say why. */
  onError?: (kind: AgentKind, message: string) => void
}

/** Folds every new line of every session file into `state`. Returns how many files had something new. */
export async function scanAgents(state: AgentState, opts: ScanOptions): Promise<number> {
  const { now } = opts
  const minMtime = now - (opts.maxAgeDays ?? 35) * 86_400_000
  const found: { f: Found; kind: AgentKind }[] = []
  for (const kind of opts.kinds ?? AGENT_KINDS) {
    if (kind === 'opencode') continue
    const list: Found[] = []
    for (const root of opts.roots[kind]) await listJsonl(root, list, 0)
    const listed = new Set<string>()
    for (const f of list) {
      listed.add(pathKey(f.path))
      const known = state.files[pathKey(f.path)]
      if (known ? f.size !== known.o : f.mtimeMs >= minMtime) found.push({ f, kind })
    }
    // Files that are gone (Claude Code clears old transcripts) need no bookmark. Nothing is dropped when no file was listed at all.
    if (list.length) for (const [k, v] of Object.entries(state.files)) if (v.k === kind && !listed.has(k)) delete state.files[k]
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
    const st: FileState = state.files[key] ?? { k: kind, o: 0 }
    if (f.size < st.o) { st.o = 0; delete st.p; delete st.m }
    state.files[key] = st
    if (f.size > st.o) {
      try {
        await readNew(f.path, f.size, st, state, seen, async (n) => { done += n; await report(false) })
        touched++
      } catch { /* unreadable for now: try again next time */ }
    }
    await report(false)
    await yieldNow()
  }
  if ((opts.kinds ?? AGENT_KINDS).includes('opencode')) {
    for (const db of await opencodeDbs(opts.roots.opencode)) {
      try {
        if (await scanOpencode(state, db, seen)) touched++
      } catch (e) {
        opts.onError?.('opencode', e instanceof Error ? e.message : 'could not read the OpenCode database')
      }
      await yieldNow()
    }
  }
  await report(true)
  state.seen = seen.flat(now)
  state.scannedAt = now
  prune(state, now)
  return touched
}

async function readNew(path: string, size: number, st: FileState, state: AgentState, seen: InstanceType<typeof Seen>, onBytes: (n: number) => Promise<void>): Promise<void> {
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
        processLines(buf, end, st, state, seen)
        st.o += end
      }
      carry = buf.subarray(end)
      await yieldNow()
    }
  } finally {
    await fh.close()
  }
}

function processLines(buf: any, end: number, st: FileState, state: AgentState, seen: InstanceType<typeof Seen>): void {
  let s = 0
  while (s < end) {
    let e = buf.indexOf(LF, s)
    if (e === -1 || e > end) e = end
    if (e > s) handle(buf, s, e, st, state, seen)
    s = e + 1
  }
}

function handle(buf: any, s: number, e: number, st: FileState, state: AgentState, seen: InstanceType<typeof Seen>): void {
  if (st.k === 'claude') {
    const hit = buf.indexOf(USAGE, s)
    if (hit < 0 || hit >= e) return
    const ev = parseClaude(parse(buf, s, e))
    if (!ev) return
    if (ev.key !== null && seen.has(ev.key, ev.t)) return
    addEvent(state, 'claude', ev)
    return
  }
  if (st.k === 'omp') {
    const hit = buf.indexOf(USAGE, s)
    if (hit < 0 || hit >= e) return
    const ev = parsePi(parse(buf, s, e))
    if (!ev) return
    if (ev.key !== null && seen.has(ev.key, ev.t)) return
    addEvent(state, 'omp', ev)
    return
  }
  const tc = buf.indexOf(TOKEN_COUNT, s)
  const isCount = tc >= 0 && tc < e
  const tx = isCount ? -1 : buf.indexOf(TURN_CONTEXT, s)
  if (!isCount && !(tx >= 0 && tx < e)) return
  const step = codexStep(st, parse(buf, s, e))
  if (step.limits && (!state.limits || step.limits.t >= state.limits.t)) state.limits = step.limits
  const ev = step.event
  if (ev && !(ev.key !== null && seen.has(ev.key, ev.t))) addEvent(state, 'codex', ev)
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

/** Which agents have anything on this machine to read: their folder, or OpenCode's database. */
export async function presentKinds(roots: Roots): Promise<Record<AgentKind, boolean>> {
  const exists = async (p: string): Promise<boolean> => { try { await stat(p); return true } catch { return false } }
  const any = async (list: string[]): Promise<boolean> => { for (const p of list) if (await exists(p)) return true; return false }
  return { claude: await any(roots.claude), codex: await any(roots.codex), omp: await any(roots.omp), opencode: (await opencodeDbs(roots.opencode)).length > 0 }
}

// Forked sessions copy their parent's messages: those before the fork belong to the parent and are skipped.
const MSG_FIELDS = (j: string): string => `message.id AS id, message.time_created AS ms, message.time_updated AS updated,
    json_extract(message.data, '$.time.completed') AS completed,
    json_extract(message.data, '${j === 'v2' ? '$.model.providerID' : '$.providerID'}') AS providerId,
    json_extract(message.data, '${j === 'v2' ? '$.model.id' : '$.modelID'}') AS modelId,
    json_extract(message.data, '$.tokens.input') AS input, json_extract(message.data, '$.tokens.output') AS output,
    json_extract(message.data, '$.tokens.reasoning') AS reasoning, json_extract(message.data, '$.tokens.cache.read') AS cacheRead,
    json_extract(message.data, '$.tokens.cache.write') AS cacheWrite, json_extract(message.data, '$.cost') AS cost`
const SQL_V2 = (cursor: boolean): string => `SELECT ${MSG_FIELDS('v2')} FROM session_message AS message JOIN session_v2 AS session ON session.id = message.session_id
  WHERE message.type = 'assistant' AND (session.fork_session_id IS NULL OR message.time_created >= session.time_created)${cursor ? ' AND message.time_updated >= ?' : ''}`
const SQL_V1 = (cursor: boolean): string => `SELECT ${MSG_FIELDS('v1')} FROM message AS message JOIN session AS session ON session.id = message.session_id
  WHERE json_extract(message.data, '$.role') = 'assistant'${cursor ? ' AND message.time_updated >= ?' : ''}`

/** Reads the finished assistant messages that changed since last time. Returns whether any were new. */
async function scanOpencode(state: AgentState, dbPath: string, seen: InstanceType<typeof Seen>): Promise<boolean> {
  // @ts-ignore node:sqlite needs Node 22.5 or newer and has no typings here
  const sqlite: any = await import('node:sqlite').catch(() => null)
  if (!sqlite) throw new Error('OpenCode keeps its sessions in a database that needs Node 22.5 or newer to read.')
  const key = pathKey(dbPath)
  const st: FileState = state.files[key] ?? { k: 'opencode', o: 0 }
  state.files[key] = st
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  let added = false
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name))
    // An install upgraded from the first version has both: its old rows were copied into the new tables.
    const sql = tables.has('session_message') && tables.has('session_v2') ? SQL_V2 : tables.has('message') && tables.has('session') ? SQL_V1 : null
    if (!sql) return false
    const cursor = st.o > 0
    const rows = (cursor ? db.prepare(sql(true)).all(st.o) : db.prepare(sql(false)).all()) as (OpencodeRow & { updated: number })[]
    let next = st.o
    for (const row of rows) {
      if (Number.isFinite(row.updated) && row.updated > next) next = row.updated
      const ev = opencodeEvent(row)
      if (!ev) continue
      if (ev.key !== null && seen.has(ev.key, ev.t)) continue
      addEvent(state, 'opencode', ev)
      added = true
    }
    st.o = next
  } finally {
    db.close()
  }
  return added
}

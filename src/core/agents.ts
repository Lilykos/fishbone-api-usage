// Coding-agent usage, worked out from the session files they keep on this machine. Pure: no file access
// here (src/node/agent-scan.ts reads the files and feeds lines in). Money is an estimate: the tokens priced at API
// list prices (src/core/prices.ts), which is not what a subscription costs.
import { claudeWindows, type ClaudeLimits } from './claude-limits'
import type { AgentView, AgentWindow, Spend } from '../protocol'
import { costOf, foldAgentDays, normalizeModel, priceOf, sumTokens, type AgentDays, type DayModel, type Tokens } from './agent-fold'
import { daysAgo, utcDay } from './dates'
import { obj, posInt, round4 } from './util'
import { AGENT_KINDS, NAMES, PRUNED_KINDS, REPORTED, type AgentKind } from './agent-registry'

export { AGENT_KINDS, REPORTED, type AgentKind }
// Re-exported from their T19 homes (agent-fold / protocol) so existing importers keep working unchanged.
export { costOf, normalizeModel, priceOf, sumTokens }
export type { AgentDays, AgentView, AgentWindow, DayModel, Spend, Tokens }
/** Providers whose spend is already in the OpenRouter or DeepSeek account totals. */
const ACCOUNT_PROVIDERS = ['openrouter', 'deepseek']

interface CodexWindow { p: number; m: number; r: number }
/** The newest rate-limit report found in a Codex session file: used percent, window length in minutes, reset time (s). */
export interface CodexLimits { t: number; plan: string | null; primary: CodexWindow | null; secondary: CodexWindow | null }

/**
 * The last seen contribution of one OpenCode message: exactly the fields `opencodeEvent` aggregates through
 * `addEvent` (its day, model, tokens, the cost OpenCode wrote down, and whether that cost went through an
 * account). Retained by message id so a database or row that later disappears cannot erase recorded spend.
 */
export interface OpencodeRetainedMessage {
  date: string
  model: string
  tokens: Tokens
  cost: number
  via: boolean
  /**
   * The source row's `time_updated` (ms) when this version was seen: a present copy replaces this entry only
   * when it wins the preference ordering (finished over unfinished, then newest update), so an older copy in
   * another database cannot overwrite a newer retained version. Absent in an entry saved before this field
   * existed; the scan reads that as the oldest possible update.
   */
  updated?: number
  /**
   * Whether the source row had finished when this version was seen, the other half of that ordering. Only
   * finished rows are ever retained, so an absent value (an entry saved before this field existed) reads as
   * finished.
   */
  finished?: boolean
}

/** Shared contribution row for folded identities. */
export type OpencodeFoldedRow = [date: string, model: string, input: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number, output: number, cost: number, via: 0 | 1]

export interface FileState {
  k: AgentKind
  /** Bytes already read (always up to just after a newline). */
  o: number
  /** Codex: the model the file is currently using. */
  m?: string
  /** Codex: the cumulative [input, cached, output] tokens of the last usage update, so the next one gives a delta. */
  p?: [number, number, number]
  /** Codex: the session id from the newest session_meta line, used only when no turn id is available. */
  s?: string
  /** Codex: the turn id from the newest turn_context line; the stable key for a logical turn across copies. */
  t?: string
  /** Antigravity: the conversation database's size and modified time (with its WAL) when it was last read. */
  g?: string
  /**
   * OpenCode only: whether this database was in the previous scan's listing. Updated every OpenCode scan
   * (true for listed databases, false for unlisted OpenCode entries) so a database that was absent at one
   * scan and present at the next is a reappearance (see the scan's consumption pass). Absent in a state
   * saved before presence tracking existed: read as unknown/not-present, so the first post-tracking scan
   * treats listed snapshot databases as reappearances, which the consumption pass is safe against because
   * that scan's seeding debits are already ledger-marked before it runs.
   */
  present?: boolean
}

export interface AgentState {
  v: 1
  days: Record<AgentKind, AgentDays>
  /** Claude, the last day or so: [minute since epoch, cost of that minute, tokens], to find the current 5-hour window. */
  recent: [number, number, number][]
  limits: CodexLimits | null
  /** Hashes of messages seen in the last three days, flat as [hash, hour, hash, hour, ...], so a copied transcript counts once. */
  seen: number[]
  /** Per-harness generation mixed into `seen` after that harness is forgotten; absent in an old state, which is generation 0. */
  seenEpochs?: Partial<Record<AgentKind, number>>
  /** Set once the OpenCode aggregate has been rebuilt from its database after the cursor-replay fix. */
  opencodeMigrated?: 1
  /**
   * OpenCode: the last seen contribution of each message id, so a day rebuild can retain messages whose row or
   * database is no longer present. Absent in a state saved before retention existed; the scan seeds it then.
   * Entries older than 30 days on a seeded day, and any seeded-day entries beyond the newest
   * `OPENCODE_MAX_RETAINED` of them, are folded into that day's remainder by the scan
   * (`compactOpencodeMessages`), so this map holds only recent per-message detail (bounded by both age and
   * count) plus any entries on days that have not seeded yet.
   */
  opencodeMessages?: Record<string, OpencodeRetainedMessage>
  /** Contribution rows shared by folded ids; repeated tokens/costs only occupy one tuple. */
  opencodeFoldedRows?: OpencodeFoldedRow[]
  /** Aligned with `opencodeDebitedIds`: each slot is [row index, updated] or null for a loser debit. */
  opencodeFoldedMessages?: ([number, number | null] | null)[]
  /**
   * OpenCode: per UTC day, the part of the saved day aggregate that no retained message accounts for (the
   * pre-retention remainder). A day key present here -- even with no models -- means the day has been seeded.
   * Absent in a state saved before retention existed.
   */
  opencodeRemainder?: Record<string, Record<string, DayModel>>
  /**
   * OpenCode: snapshot of the public-accounting cursors, by database key (pathKeys, as in `files`): each known
   * database's packed cursor (`files[key].o`, its last seen `time_updated`) at the moment retention seeding
   * first initialized for this state. Captured by the scan at the entry of the first OpenCode scan of a state
   * that has no snapshot yet, from the opencode entries already in `files` at that moment -- before that scan
   * creates entries for databases first seen in it -- and persisted here, never recaptured. A pre-snapshot
   * state therefore captures exactly the public scanner's cursors at its first post-upgrade scan; a fresh
   * state captures the (usually empty) entry set of its first scan. This replaces the round-6 key list with
   * the cursor per key, because a known database alone is not sufficient eligibility: a copy in a snapshot
   * database that was still unfinished during public accounting (finished later, at the same or an older
   * update) was never counted. A loser copy may debit a seeded remainder only when its database is in this
   * snapshot AND the copy had already finished then -- its `time_completed` at or under the snapshot cursor
   * for that database (see the scan). A database with no entry here, or a malformed entry dropped at unpack,
   * has no eligible copies. Absent in a state saved before this field existed.
   */
  opencodeSeedCursors?: Record<string, number>
  /**
   * OpenCode: the persisted debit ledger -- the exact message id strings whose one loser-copy debit against
   * a remainder has already been taken, in any path (seeding-time subtraction, seeded-day consumption, or
   * the reappearance consumption pass; see the scan). A loser debit for an id in this list never happens
   * again, whatever databases come and go, because the saved aggregate counted exactly one copy of the id:
   * a second debit in another bucket would erase an unrelated absent row sharing that bucket. An entry is
   * recorded when the debit is applied, even when it clamps to zero (a clamped debit still counts as the
   * id's one debit). Absent in a state saved before the ledger existed: treated as empty, and a malformed
   * value is dropped at unpack the same way. Entries are the id strings themselves, not a 32-bit hash of
   * them: two distinct ids can collide under `hash32` and would then suppress each other's debit forever.
   * A numeric entry (a dev-only state saved by an earlier round of this work, which stored hashes) is
   * dropped at unpack as absent -- no shipped retention state carries a numeric ledger.
   * `forgetAgent('opencode')` clears it with the retained messages and remainders.
   */
  opencodeDebitedIds?: string[]
  files: Record<string, FileState>
  scannedAt: number | null
}

export const emptyState = (): AgentState => ({ v: 1, days: Object.fromEntries(AGENT_KINDS.map((k) => [k, {}])) as Record<AgentKind, AgentDays>, recent: [], limits: null, seen: [], seenEpochs: {}, opencodeMigrated: 1, opencodeMessages: {}, opencodeFoldedRows: [], opencodeFoldedMessages: [], opencodeRemainder: {}, opencodeDebitedIds: [], files: {}, scannedAt: null })

const HOUR = 3_600_000
export const KEEP_DAYS = 120
/** OpenCode retained messages older than this many days are folded into their day's remainder (see below). */
export const OPENCODE_COMPACT_DAYS = 30
/**
 * OpenCode retained messages on seeded days are also folded (oldest first) once more than this many remain,
 * however recent they are, so the retained map's size is bounded by count as well as age (see below).
 */
export const OPENCODE_MAX_RETAINED = 4000
const SEEN_HOURS = 72
const RECENT_MINUTES = 26 * 60
/** How far back Claude's current 5-hour window needs minute-level detail. */
export const RECENT_WINDOW_MS = RECENT_MINUTES * 60_000
const WINDOW_MS = 5 * HOUR

// ---- parsing ----

export interface UsageEvent {
  t: number
  date: string
  model: string
  tokens: Tokens
  key: number | null
  /** The cost the agent wrote down itself, when it does (OpenCode, OMP). */
  cost?: number
  /** That cost went through an OpenRouter or DeepSeek key. */
  via?: boolean
}

/** FNV-1a, 32 bits. */
export function hash32(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return h >>> 0
}

/** A short key for a session file's path: the state is kept in small pieces, and full paths made it too big. */
export const pathKey = (path: string): string => hash32(path).toString(36) + '.' + hash32(`${path.length}:${path.split('').reverse().join('')}`).toString(36)

/** The dedup generation of one harness. A state saved before generations existed is generation 0. */
export const seenEpoch = (state: AgentState, kind: AgentKind): number => state.seenEpochs?.[kind] ?? 0

/** The hash actually remembered for a message. Generation 0 keeps the old key, so an old state still dedupes. */
export const seenKey = (kind: AgentKind, key: number, epoch: number): number => (epoch === 0 ? key : hash32(`${kind}:${epoch}:${key}`))

/** Orca keeps a value up to 256 KB, so the state is saved in pieces well under that. */
const PART_CHARS = 90_000
export function packState(state: AgentState): string[] {
  const s = JSON.stringify(state)
  const parts: string[] = []
  for (let i = 0; i < s.length; i += PART_CHARS) parts.push(s.slice(i, i + PART_CHARS))
  return parts
}
/**
 * The post-parse normalization shared by the whole-parse path and the truncated-pack salvage path below.
 * A state saved before an agent existed has no days for it.
 */
function normalizeState(o: AgentState): AgentState {
  for (const k of AGENT_KINDS) o.days[k] ??= {}
  // A state saved before OpenCode retention existed has neither field: leave them absent (the scan treats
  // absent as not yet seeded and seeds each rebuilt day then), and drop a malformed value the same way. An
  // entry saved before `updated`/`finished` existed likewise keeps them absent; the scan reads a missing
  // update as the oldest possible, so the next present copy replaces it instead of crashing on it.
  if (o.opencodeMessages !== undefined && (typeof o.opencodeMessages !== 'object' || o.opencodeMessages === null || Array.isArray(o.opencodeMessages))) delete o.opencodeMessages
  if (o.opencodeFoldedRows !== undefined && (!Array.isArray(o.opencodeFoldedRows) || o.opencodeFoldedRows.some((row) => !Array.isArray(row) || row.length !== 9 || typeof row[0] !== 'string' || typeof row[1] !== 'string' || row.slice(2, 8).some((n: unknown) => typeof n !== 'number' || !Number.isFinite(n)) || (row[8] !== 0 && row[8] !== 1)))) {
    delete o.opencodeFoldedRows
    delete o.opencodeFoldedMessages
  }
  if (o.opencodeFoldedMessages !== undefined) {
    if (!Array.isArray(o.opencodeFoldedMessages)) delete o.opencodeFoldedMessages
    else o.opencodeFoldedMessages = o.opencodeFoldedMessages.map((entry) => Array.isArray(entry) && entry.length === 2 && Number.isInteger(entry[0]) && entry[0] >= 0 && entry[0] < (o.opencodeFoldedRows?.length ?? 0) && (entry[1] === null || typeof entry[1] === 'number' && Number.isFinite(entry[1])) ? entry as [number, number | null] : null)
  }
  if (o.opencodeRemainder !== undefined && (typeof o.opencodeRemainder !== 'object' || o.opencodeRemainder === null || Array.isArray(o.opencodeRemainder))) delete o.opencodeRemainder
  // The snapshot cursors likewise stay absent in a pre-snapshot state (the scan captures them at the next
  // scan entry). A malformed map is dropped rather than trusted as an eligibility set, and a malformed
  // entry is dropped on its own, so that database simply has no eligible loser copies.
  if (o.opencodeSeedCursors !== undefined) {
    const cursors: unknown = o.opencodeSeedCursors
    if (typeof cursors !== 'object' || cursors === null || Array.isArray(cursors)) delete o.opencodeSeedCursors
    else for (const [key, v] of Object.entries(cursors as Record<string, unknown>)) if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) delete (cursors as Record<string, unknown>)[key]
  }
  // The counted-Seen snapshot field no longer exists: counted copies are identified from the live `seen`
  // pairs captured at scan entry, so a value saved beside this state by an older build is dropped here
  // rather than kept or trusted -- its hashes would only duplicate what `seen` itself still carries.
  if ('opencodeCountedSeen' in o) delete (o as AgentState & { opencodeCountedSeen?: unknown }).opencodeCountedSeen
  // The debit ledger likewise stays absent in a pre-ledger state (the scan treats absent as empty). A
  // malformed field is dropped whole rather than trusted as a debit record, and a non-string entry is
  // dropped on its own (a numeric entry is a dev-only hash-era ledger record, treated as absent), so no
  // phantom debit suppresses a legitimate one.
  if (o.opencodeDebitedIds !== undefined) {
    if (!Array.isArray(o.opencodeDebitedIds)) {
      delete o.opencodeDebitedIds
      delete o.opencodeFoldedMessages
    } else {
      // Folded slots use the ledger's positions. Filter both arrays with the same original indices;
      // otherwise an invalid ledger entry shifts every later id onto another id's contribution.
      const valid = o.opencodeDebitedIds.map((v) => typeof v === 'string')
      if (o.opencodeFoldedMessages) o.opencodeFoldedMessages = o.opencodeFoldedMessages.filter((_, i) => valid[i])
      o.opencodeDebitedIds = o.opencodeDebitedIds.filter((v): v is string => typeof v === 'string')
    }
  } else delete o.opencodeFoldedMessages
  // Presence flags round-trip as saved; a non-boolean flag is unknown presence, dropped like an absent one.
  if (o.files && typeof o.files === 'object') for (const f of Object.values(o.files)) if (f && typeof f === 'object' && f.present !== undefined && typeof f.present !== 'boolean') delete f.present
  // A state saved by the round-6 code carries the snapshot as a bare key list (`opencodeSeedDbs`) instead of
  // this cursor map. Those states are dev-only and unshipped, but they must not crash or lose eligibility
  // wholesale: derive each listed database's cursor from the `files` entry saved beside it in the same
  // state (the best remaining record of its public cursor), then drop the legacy field. A listed database
  // with no usable file entry gets no cursor, so its copies stay ineligible.
  const legacy = o as AgentState & { opencodeSeedDbs?: unknown }
  if (legacy.opencodeSeedDbs !== undefined) {
    if (o.opencodeSeedCursors === undefined && Array.isArray(legacy.opencodeSeedDbs) && legacy.opencodeSeedDbs.every((v) => typeof v === 'string')) {
      const derived: Record<string, number> = {}
      for (const key of legacy.opencodeSeedDbs as string[]) {
        const cursor = o.files?.[key]?.o
        if (typeof cursor === 'number' && Number.isFinite(cursor) && cursor >= 0) derived[key] = cursor
      }
      o.opencodeSeedCursors = derived
    }
    delete legacy.opencodeSeedDbs
  }
  return o
}

// ---- truncated-pack salvage ----
// A pack saved before compaction could exceed the storage quota mid-way: the pieces then join to a JSON prefix
// whose parse fails, and falling back to emptyState lost every day aggregate in it. Salvage walks that prefix
// field by field: a field whose value closes before the end is kept whole, the one field cut mid-stream
// (`opencodeMessages`) keeps its complete entries, and everything past the cut stays absent -- the scan treats
// absent retention/ledger/files exactly as in a pre-retention state (seeding rebuilds OpenCode from its
// databases, files rebuild by rescan), so the salvaged days and seen survive. It never throws.

const scanWs = (s: string, i: number): number => {
  while (i < s.length && (s[i] === ' ' || s[i] === '\n' || s[i] === '\r' || s[i] === '\t')) i++
  return i
}

/** Just past the closing quote of the string at `i`, or -1 when the cut falls inside it. */
function scanStringEnd(s: string, i: number): number {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') j++
    else if (s[j] === '"') return j + 1
  }
  return -1
}

/**
 * Just past the JSON value at `i`. -1 when the value runs unfinished to the end of the string (a primitive
 * reaching the end counts as unfinished: it may be the prefix of a longer one), -2 on a mismatched bracket.
 */
function scanValueEnd(s: string, i: number): number {
  const c = s[i]
  if (c === '"') return scanStringEnd(s, i)
  if (c === '{' || c === '[') {
    const stack: string[] = []
    let inString = false
    for (let j = i; j < s.length; j++) {
      const ch = s[j]
      if (inString) {
        if (ch === '\\') j++
        else if (ch === '"') inString = false
      } else if (ch === '"') inString = true
      else if (ch === '{' || ch === '[') stack.push(ch)
      else if (ch === '}' || ch === ']') {
        const open = stack.pop()
        if (open === undefined || (ch === '}' ? open !== '{' : open !== '[')) return -2
        if (!stack.length) return j + 1
      }
    }
    return -1
  }
  let j = i
  while (j < s.length && s[j] !== ',' && s[j] !== '}' && s[j] !== ']' && s[j] !== ' ' && s[j] !== '\n' && s[j] !== '\r' && s[j] !== '\t') j++
  return j === i ? -2 : j < s.length ? j : -1
}

const parseSlice = (s: string, from: number, to: number): { ok: true; value: unknown } | { ok: false; value: undefined } => {
  try {
    return { ok: true, value: JSON.parse(s.slice(from, to)) as unknown }
  } catch {
    return { ok: false, value: undefined }
  }
}

/** The complete entries of the `opencodeMessages` object at `i`, or null on a malformed prefix. */
function salvageMessages(s: string, i: number): Record<string, unknown> | null {
  const out: Record<string, unknown> = {}
  let j = scanWs(s, i + 1)
  if (j < s.length && s[j] === '}') return out
  for (;;) {
    j = scanWs(s, j)
    if (j >= s.length) return out
    if (s[j] !== '"') return null
    const keyEnd = scanStringEnd(s, j)
    if (keyEnd < 0) return out
    const key = parseSlice(s, j, keyEnd)
    if (!key.ok || typeof key.value !== 'string') return null
    j = scanWs(s, keyEnd)
    if (j >= s.length) return out
    if (s[j] !== ':') return null
    j = scanWs(s, j + 1)
    if (j >= s.length) return out
    const end = scanValueEnd(s, j)
    if (end === -1) return out
    if (end < 0) return null
    const value = parseSlice(s, j, end)
    if (!value.ok) return null
    out[key.value] = value.value
    j = scanWs(s, end)
    if (j >= s.length) return out
    if (s[j] === '}') return out
    if (s[j] !== ',') return null
    j++
  }
}

/**
 * The state a truncated pack prefix still proves, or null when it proves too little: `days` must have been
 * salvaged complete (it is the history worth keeping), and a salvaged `v` other than 1 is not this format.
 * A missing `v` is set to 1 -- the cut can only fall after it when `days` survived, and a `v` present but
 * unterminated would have been dropped with its field. Fields the cut dropped past `days` default to the
 * empty values the scan expects (files rebuild by rescan, the rest as in a pre-retention state).
 */
function salvageTruncatedState(joined: string): AgentState | null {
  try {
    let i = scanWs(joined, 0)
    if (joined[i] !== '{') return null
    const o: Record<string, unknown> = {}
    i++
    for (;;) {
      i = scanWs(joined, i)
      if (i >= joined.length || joined[i] === '}') break
      if (joined[i] !== '"') return null
      const keyEnd = scanStringEnd(joined, i)
      if (keyEnd < 0) break
      const key = parseSlice(joined, i, keyEnd)
      if (!key.ok || typeof key.value !== 'string') return null
      i = scanWs(joined, keyEnd)
      if (i >= joined.length) break
      if (joined[i] !== ':') return null
      i = scanWs(joined, i + 1)
      if (i >= joined.length) break
      const end = scanValueEnd(joined, i)
      if (end === -2) return null
      if (end < 0) {
        // The cut field: only retained messages salvage entry by entry; any other cut field is absent, and
        // fields after it are unreachable in a truncated prefix, so the walk stops here either way.
        if (key.value === 'opencodeMessages' && joined[i] === '{') {
          const messages = salvageMessages(joined, i)
          if (messages === null) return null
          o[key.value] = messages
        }
        break
      }
      const value = parseSlice(joined, i, end)
      if (!value.ok) return null
      o[key.value] = value.value
      i = scanWs(joined, end)
      if (i >= joined.length || joined[i] === '}') break
      if (joined[i] !== ',') return null
      i++
    }
    const days = o.days
    if (!days || typeof days !== 'object' || Array.isArray(days)) return null
    if ('v' in o && o.v !== 1) return null
    o.v = 1
    if (!o.files || typeof o.files !== 'object' || Array.isArray(o.files)) o.files = {}
    if (!Array.isArray(o.recent)) o.recent = []
    if (!Array.isArray(o.seen)) o.seen = []
    if (o.limits === undefined) o.limits = null
    if (o.scannedAt === undefined) o.scannedAt = null
    return normalizeState(o as unknown as AgentState)
  } catch {
    return null
  }
}

/** The state from its pieces: the whole parse when they make a whole state, else the salvageable prefix. */
export function unpackState(parts: string[]): AgentState | null {
  const joined = parts.join('')
  try {
    const o = JSON.parse(joined) as AgentState
    if (!o || o.v !== 1 || !o.days || !o.files) return null
    return normalizeState(o)
  } catch {
    return salvageTruncatedState(joined)
  }
}

/** One Claude Code transcript line, or null when it carries no usage. Claude Code repeats a message's usage on every content block line. */
export function parseClaude(line: unknown): UsageEvent | null {
  const o = obj(line)
  const m = obj(o?.message)
  const u = obj(m?.usage)
  if (!o || !m || !u) return null
  if (o.type !== undefined && o.type !== 'assistant') return null
  const model = typeof m.model === 'string' ? m.model : ''
  if (!model || model.startsWith('<')) return null
  const t = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
  if (!Number.isFinite(t)) return null
  const cc = obj(u.cache_creation)
  const w5 = posInt(cc?.ephemeral_5m_input_tokens), w1 = posInt(cc?.ephemeral_1h_input_tokens)
  const created = posInt(u.cache_creation_input_tokens)
  const tokens: Tokens = { input: posInt(u.input_tokens), cacheRead: posInt(u.cache_read_input_tokens), cacheWrite5m: cc ? w5 : created, cacheWrite1h: cc ? w1 : 0, output: posInt(u.output_tokens) }
  if (sumTokens(tokens) === 0) return null
  const id = typeof m.id === 'string' ? m.id : ''
  return { t, date: utcDay(t), model, tokens, key: id ? hash32(`${id}:${typeof o.requestId === 'string' ? o.requestId : ''}`) : null }
}

const money = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const goesViaAccount = (provider: unknown): boolean => typeof provider === 'string' && ACCOUNT_PROVIDERS.includes(provider.toLowerCase())

/**
 * One Pi or OMP session line: an assistant message with its token counts and the cost the harness worked out.
 * Null for any other line. The line's own id is its key, so a session copied into a new file counts once.
 * Pi and OMP are separate harnesses, so the same message id in each gets its own key and both are counted in
 * full. OMP keeps the key it has always used, so a state saved before Pi existed needs no migration for it.
 * Pi's `output` already includes its reasoning tokens (in the local transcripts totalTokens is exactly
 * input + output + cacheRead + cacheWrite), so `reasoning` is not added a second time.
 */
export function parsePi(line: unknown, kind: AgentKind = 'omp'): UsageEvent | null {
  const o = obj(line)
  const m = obj(o?.message)
  if (!o || o.type !== 'message' || !m || m.role !== 'assistant') return null
  const u = obj(m.usage)
  if (!u) return null
  const tokens: Tokens = { input: posInt(u.input), cacheRead: posInt(u.cacheRead), cacheWrite5m: posInt(u.cacheWrite), cacheWrite1h: 0, output: posInt(u.output) }
  if (sumTokens(tokens) === 0) return null
  const t = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : typeof m.timestamp === 'number' ? m.timestamp : NaN
  if (!Number.isFinite(t)) return null
  const cost = money(obj(u.cost)?.total)
  const model = typeof m.model === 'string' && m.model ? m.model : 'unknown'
  const prefix = kind === 'pi' ? 'pi-agent:' : 'pi:'
  return { t, date: utcDay(t), model, tokens, key: typeof o.id === 'string' ? hash32(prefix + o.id) : null, cost, via: goesViaAccount(m.provider) }
}

/** One row of OpenCode's message table, as the scan selects it. */
export interface OpencodeRow {
  id: string
  /** When the message was created, ms. */
  ms: number
  /** When it finished, ms; null while it is still streaming. */
  completed: number | null
  providerId: string | null
  modelId: string | null
  input: number | null
  output: number | null
  reasoning: number | null
  cacheRead: number | null
  cacheWrite: number | null
  cost: number | null
}

/** A finished OpenCode assistant message as a usage event; null while it still streams or when it used nothing. */
export function opencodeEvent(row: OpencodeRow): UsageEvent | null {
  if (row.completed === null || !Number.isFinite(row.ms) || row.ms <= 0) return null
  const tokens: Tokens = { input: posInt(row.input), cacheRead: posInt(row.cacheRead), cacheWrite5m: posInt(row.cacheWrite), cacheWrite1h: 0, output: posInt(row.output) + posInt(row.reasoning) }
  if (sumTokens(tokens) === 0) return null
  const model = row.modelId ? row.modelId : 'unknown'
  return { t: row.ms, date: utcDay(row.ms), model, tokens, key: hash32('opencode:' + row.id), cost: money(row.cost), via: goesViaAccount(row.providerId) }
}

interface CodexStep { event: UsageEvent | null; limits: CodexLimits | null }

/**
 * One Codex session line. Codex reports cumulative token totals, so each update's delta from the previous one is
 * what that stretch of the session used; `st` carries the previous totals, the current model, and the session and
 * turn ids from line to line.
 *
 * The event key identifies a logical turn across copies of a transcript: a resumed session may get a new session
 * id but keeps its turn id, so the turn id is preferred. `root_turn_id` is deliberately not used because
 * independent subagents share it. When no turn id is present, the session id plus the timestamp and cumulative
 * totals are the best available identity; when neither is present the event has no key and cannot be deduped
 * across files. Codex turn ids are treated as unique; if a future Codex version reuses one for two independent
 * sessions with the same model, timestamp and totals, they are indistinguishable from a replay.
 */
export function codexStep(st: FileState, line: unknown): CodexStep {
  const none: CodexStep = { event: null, limits: null }
  const o = obj(line)
  const p = obj(o?.payload)
  if (!o || !p) return none
  if (o.type === 'session_meta') {
    if (typeof p.id === 'string' && p.id) {
      st.s = p.id
      // A new session in this file starts its own turn sequence; the old turn id must not leak into it.
      delete st.t
    }
    return none
  }
  if (o.type === 'turn_context') {
    if (typeof p.model === 'string' && p.model) st.m = p.model
    if (typeof p.turn_id === 'string' && p.turn_id) st.t = p.turn_id
    return none
  }
  if (o.type !== 'event_msg' || p.type !== 'token_count') return none
  const t = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
  if (!Number.isFinite(t)) return none
  let limits: CodexLimits | null = null
  const rl = obj(p.rate_limits)
  if (rl) {
    const win = (w: unknown): CodexWindow | null => { const x = obj(w); return x && typeof x.used_percent === 'number' && typeof x.resets_at === 'number' ? { p: x.used_percent, m: posInt(x.window_minutes), r: x.resets_at } : null }
    const primary = win(rl.primary), secondary = win(rl.secondary)
    if (primary || secondary) limits = { t, plan: typeof rl.plan_type === 'string' ? rl.plan_type : null, primary, secondary }
  }
  const total = obj(obj(p.info)?.total_token_usage)
  if (!total) return { event: null, limits }
  const cur: [number, number, number] = [posInt(total.input_tokens), posInt(total.cached_input_tokens), posInt(total.output_tokens)]
  const prev = st.p ?? [0, 0, 0]
  st.p = cur
  const d = [cur[0] - prev[0], cur[1] - prev[1], cur[2] - prev[2]]
  // A total that went down means the counter restarted: nothing to add for this update.
  if (d.some((x) => x < 0) || d[0] + d[2] === 0) return { event: null, limits }
  const cached = Math.min(d[1], d[0])
  const tokens: Tokens = { input: d[0] - cached, cacheRead: cached, cacheWrite5m: 0, cacheWrite1h: 0, output: d[2] }
  // `logical` prefers the logical turn, so a replay under a new session id still matches. The rest of the key
  // keeps separate updates in one turn distinct.
  const logical = st.t || st.s || ''
  const key = logical ? hash32(`codex:${logical}:${st.m || 'unknown'}:${t}:${cur[0]},${cur[1]},${cur[2]}`) : null
  return { event: { t, date: utcDay(t), model: st.m || 'unknown', tokens, key }, limits }
}

// ---- folding events into the state ----

/** Which message hashes were seen recently, in memory while scanning. */
export class Seen {
  private m = new Map<number, number>()
  readonly snapshot: number[] = []
  private cutoff: number
  constructor(flatState: number[], now = Date.now()) {
    this.cutoff = Math.floor(now / HOUR) - SEEN_HOURS
    for (let i = 0; i + 1 < flatState.length; i += 2) {
      this.m.set(flatState[i], flatState[i + 1])
      if (flatState[i + 1] >= this.cutoff) this.snapshot.push(flatState[i], flatState[i + 1])
    }
  }
  /** True when this hash was already counted; remembers it otherwise. */
  has(key: number, t: number): boolean {
    if (this.m.has(key)) return true
    const hour = Math.floor(t / HOUR)
    this.m.set(key, hour)
    // Keep progress checkpoints current without retaining old history in the serialized state.
    if (hour >= this.cutoff) this.snapshot.push(key, hour)
    return false
  }
  flat(now: number): number[] {
    const cutoff = Math.floor(now / HOUR) - SEEN_HOURS
    const out: number[] = []
    for (const [k, h] of this.m) if (h >= cutoff) out.push(k, h)
    return out
  }
}

/**
 * Folds one event into the state unless its key was already seen, and says whether it was added. This is the one
 * dedupe path for the file and Antigravity readers: an event without a key cannot be deduped and is always
 * counted; a seen key skips the event; any other key is remembered and the event is counted. It still asks
 * `Seen.has` for the unseen case, because remembering the key there is what makes a later replay of the same
 * line dedupe. The generation (seenEpoch) is applied here exactly as the call sites did, so ignoring an agent
 * and turning it back on still counts its recent history again. OpenCode is not on this path: its rows are
 * replaced per day from the database, not added once by hash.
 */
export function addOnce(state: AgentState, kind: AgentKind, ev: UsageEvent, seen: Seen, opts: AddEventOptions = {}): boolean {
  const key = ev.key === null ? null : seenKey(kind, ev.key, seenEpoch(state, kind))
  if (key !== null && seen.has(key, ev.t)) return false
  addEvent(state, kind, ev, opts)
  return true
}

interface AddEventOptions {
  /**
   * Claude only: only minutes at or after this time are tracked in `state.recent`, the short window used for the
   * current 5-hour limit. Day/model totals are always updated. A long first scan passes the scan's recent cutoff
   * so old events cannot grow `state.recent` or make its minute lookup quadratic; omitting it keeps the old
   * behavior for callers and tests.
   */
  recentSince?: number
}

export function addEvent(state: AgentState, kind: AgentKind, e: UsageEvent, opts: AddEventOptions = {}): void {
  const day = (state.days[kind][e.date] ??= {})
  const row = (day[e.model] ??= { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0 })
  row.input += e.tokens.input; row.cacheRead += e.tokens.cacheRead; row.cacheWrite5m += e.tokens.cacheWrite5m
  row.cacheWrite1h += e.tokens.cacheWrite1h; row.output += e.tokens.output; row.n++
  if (e.cost !== undefined) {
    row.c = round4((row.c ?? 0) + e.cost)
    if (e.via) row.v = round4((row.v ?? 0) + e.cost)
  }
  if (kind === 'claude' && (opts.recentSince === undefined || e.t >= opts.recentSince)) {
    const minute = Math.floor(e.t / 60_000)
    const price = priceOf(e.model)
    const cost = price ? costOf(e.tokens, price) : 0
    const last = state.recent[state.recent.length - 1]
    const hit = last && last[0] === minute ? last : state.recent.find((r) => r[0] === minute)
    if (hit) { hit[1] = round4(hit[1] + cost); hit[2] += sumTokens(e.tokens) } else state.recent.push([minute, cost, sumTokens(e.tokens)])
  }
}

/** Drops everything read for one agent. Returns whether there was anything. */
export function forgetAgent(state: AgentState, kind: AgentKind): boolean {
  let had = Object.keys(state.days[kind]).length > 0
  state.days[kind] = {}
  for (const [path, f] of Object.entries(state.files)) if (f.k === kind) { delete state.files[path]; had = true }
  if (kind === 'opencode') {
    // The retained messages must go with the days, or the next rebuild would resurrect what was forgotten.
    if (state.opencodeMessages && Object.keys(state.opencodeMessages).length) had = true
    if (state.opencodeFoldedMessages?.some(Boolean)) had = true
    if (state.opencodeRemainder && Object.keys(state.opencodeRemainder).length) had = true
    if (state.opencodeDebitedIds && state.opencodeDebitedIds.length) had = true
    state.opencodeMessages = {}
    state.opencodeFoldedRows = []
    state.opencodeFoldedMessages = []
    state.opencodeRemainder = {}
    // The ledger goes with them: a forgotten agent rebuilds from its present databases, and a debit entry
    // left behind would suppress the one legitimate seeding debit of the rebuilt history.
    state.opencodeDebitedIds = []
  } else if (kind === 'claude') {
    // The 5-hour window is Claude's. The remembered hashes are shared and expire in three days; only Claude's
    // generation below moves on, so the other harnesses keep deduping against the hashes they already have.
    if (state.recent.length) had = true
    state.recent = []
  } else if (kind === 'codex' && state.limits) {
    // Codex's limits only. Forgetting Pi or OMP must not hide Codex's windows.
    state.limits = null
    had = true
  }
  // The files are re-read when the agent is turned back on. A new generation makes its recent messages count
  // again without clearing the hashes every other harness relies on.
  if (had) state.seenEpochs = { ...(state.seenEpochs ?? {}), [kind]: seenEpoch(state, kind) + 1 }
  return had
}

/** Keeps only what is still useful: old days, old minutes and old message hashes go. */
export function prune(state: AgentState, now: number): void {
  const oldest = daysAgo(now, KEEP_DAYS)
  for (const kind of PRUNED_KINDS) for (const d of Object.keys(state.days[kind])) if (d < oldest) delete state.days[kind][d]
  // Retained OpenCode messages and remainders follow the same horizon as the OpenCode days themselves.
  // OpenCode days are never age-pruned today (pruneDays: false), so this is a no-op until the registry says
  // otherwise; keying it to PRUNED_KINDS keeps the two horizons from drifting into a new, invented one.
  if (PRUNED_KINDS.includes('opencode')) {
    if (state.opencodeMessages) for (const [id, m] of Object.entries(state.opencodeMessages)) if (m.date < oldest) delete state.opencodeMessages[id]
    if (state.opencodeFoldedMessages) for (const [i, m] of state.opencodeFoldedMessages.entries()) if (m && (state.opencodeFoldedRows?.[m[0]]?.[0] ?? '') < oldest) state.opencodeFoldedMessages[i] = null
    if (state.opencodeRemainder) for (const d of Object.keys(state.opencodeRemainder)) if (d < oldest) delete state.opencodeRemainder[d]
  }
  const cut = Math.floor(now / 60_000) - RECENT_MINUTES
  state.recent = state.recent.filter((r) => r[0] >= cut).sort((a, b) => a[0] - b[0])
}

/**
 * Folds retained OpenCode messages into their per-day remainders, and drops the folded entries, bounding
 * the retained map by BOTH age and count. An entry folds when its day is seeded (below) and either it is
 * older than 30 days, or -- however recent it is -- folding it is needed to bring the seeded-day entries
 * down to `OPENCODE_MAX_RETAINED`, oldest first. The count bound exists because age alone did not bound
 * the size: on a real machine all ~18,450 retained messages were dated within the last 12 days (a burst
 * history inside the 30-day window), the age cutoff folded nothing, and the packed state still exceeded
 * Orca's 5 MiB storage quota. One retained entry is ~210 bytes of JSON, so the newest 4,000 seeded-day
 * entries cost ~4,000 x ~210 B = ~0.84 MB (plus any unseeded-day entries, below, and the identity
 * ledger). The retained detail stays bounded; exact IDs still grow with history. A day's remainder row is
 * a few numbers per model, so folding is what makes the bound cheap. Totals do not move: the day aggregate is untouched here, and at the next
 * rebuild of the day the remainder merges into the same day/model buckets the retained entries folded from,
 * so retained-plus-remainder recomputes the same aggregate (`rebuildDayAggregate` in the scan).
 *
 * Fold order is deterministic: seeded-day entries sort ascending by (date, updated, id) -- an absent or
 * non-finite `updated` reads as the oldest possible, as elsewhere in the scan -- every entry older than
 * the cutoff folds, then the oldest remaining entries fold until at most `OPENCODE_MAX_RETAINED`
 * seeded-day entries remain. A second compaction on the result folds nothing more: the aged entries are
 * gone and the seeded-day count is already at or under the cap, so the fold is idempotent. The effective
 * per-message window on seeded days is therefore the last 4,000 messages and the last 30 days, whichever
 * is smaller.
 *
 * Only a SEEDED day (its key present in `opencodeRemainder`, even empty) may receive a fold, and only
 * seeded-day entries count toward the cap. Folding into an unseeded day would create that key with only
 * the folded amounts in it: the day would then read as seeded, the seeding computation that carries the
 * saved aggregate minus the retained base as its remainder would never run for it, and the part of the
 * saved total no retained message accounts for would be lost on the next rebuild -- the never-below-saved
 * invariant seeding exists to keep. So an entry on an unseeded day neither folds nor counts toward the
 * cap, however old or numerous such entries are; it stays retained, seeding creates the day's key during
 * a later scan, and a scan after that folds it (by age, or by count if it is then among the oldest).
 *
 * Folding is a debit-equivalent for the ledger: the entry's amount now lives in the remainder, so its id
 * is recorded in `opencodeDebitedIds` (if absent) and a later loser-copy debit for the same id is
 * suppressed -- the amount must not be subtracted from a remainder a second time. Money folds in the
 * rounded space `addEvent` uses (`round4` per message, on the 4-decimal grid the saved rows are on).
 * Deleting the entry is what makes a repeat compaction idempotent: folded ids are gone, so nothing folds
 * twice, and if the compacted state could not be saved this scan, the next scan redoes the fold from the
 * oversized saved state and saves then.
 *
 * The shared folded rows and aligned ledger slots preserve enough per-id information to replace a later
 * changed copy exactly. States compacted by older code have only the debit ID, so their prior amount and
 * update clock cannot be recovered; those IDs are kept idempotent without guessing an update delta.
 */
function discardUnreferencedFoldedRows(state: AgentState): void {
  const rows = state.opencodeFoldedRows
  if (!rows?.length) return
  const slots = state.opencodeFoldedMessages ?? []
  const referenced = new Set<number>()
  for (const slot of slots) if (slot) referenced.add(slot[0])
  if (referenced.size === rows.length) return
  const remap = new Map<number, number>()
  const live: OpencodeFoldedRow[] = []
  for (const slot of slots) {
    if (!slot) continue
    let index = remap.get(slot[0])
    if (index === undefined) {
      index = live.length
      live.push(rows[slot[0]])
      remap.set(slot[0], index)
    }
    slot[0] = index
  }
  state.opencodeFoldedRows = live
}

export function compactOpencodeMessages(state: AgentState, now: number): void {
  const messages = state.opencodeMessages
  const remainder = state.opencodeRemainder
  if (!messages || !remainder) { discardUnreferencedFoldedRows(state); return }
  const cutoff = daysAgo(now, OPENCODE_COMPACT_DAYS)
  // Seeded-day candidates only (a remainder key present, even empty); unseeded-day entries neither fold
  // nor count toward the cap. Sorted oldest first by (date, updated, id) so the fold order -- and the
  // ledger order it appends in -- is the same on every run however the map was built.
  const byAge: (a: [string, OpencodeRetainedMessage], b: [string, OpencodeRetainedMessage]) => number = ([idA, a], [idB, b]) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1
    const updA = typeof a.updated === 'number' && Number.isFinite(a.updated) ? a.updated : Number.NEGATIVE_INFINITY
    const updB = typeof b.updated === 'number' && Number.isFinite(b.updated) ? b.updated : Number.NEGATIVE_INFINITY
    if (updA !== updB) return updA < updB ? -1 : 1
    return idA < idB ? -1 : idA > idB ? 1 : 0
  }
  const seeded = Object.entries(messages)
    .filter(([, entry]) => Object.prototype.hasOwnProperty.call(remainder, entry.date))
    .sort(byAge)
  if (!seeded.length) return
  // Age folds first; then, if more seeded-day entries remain than the cap allows, the oldest survivors
  // fold too until exactly the cap remains. (Aged entries sort first anyway, being the oldest dates, but
  // counting them explicitly keeps the two rules independent.)
  const toFold: [string, OpencodeRetainedMessage][] = []
  for (const pair of seeded) if (pair[1].date < cutoff) toFold.push(pair)
  let excess = seeded.length - toFold.length - OPENCODE_MAX_RETAINED
  if (excess > 0) for (const pair of seeded) {
    if (excess <= 0) break
    if (pair[1].date < cutoff) continue
    toFold.push(pair)
    excess--
  }
  if (!toFold.length) { discardUnreferencedFoldedRows(state); return }
  toFold.sort(byAge)
  let debitIndex: Map<string, number> | undefined
  let rowIndex: Map<string, number> | undefined
  for (const [id, entry] of toFold) {
    const row = (remainder[entry.date][entry.model] ??= { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0 })
    row.input += entry.tokens.input; row.cacheRead += entry.tokens.cacheRead; row.cacheWrite5m += entry.tokens.cacheWrite5m
    row.cacheWrite1h += entry.tokens.cacheWrite1h; row.output += entry.tokens.output; row.n++
    row.c = round4((row.c ?? 0) + entry.cost)
    if (entry.via) row.v = round4((row.v ?? 0) + entry.cost)
    const ledger = (state.opencodeDebitedIds ??= [])
    debitIndex ??= new Map(ledger.map((value, index) => [value, index]))
    let slot = debitIndex.get(id)
    if (slot === undefined) { slot = ledger.length; ledger.push(id); debitIndex.set(id, slot) }
    const rows = (state.opencodeFoldedRows ??= [])
    const foldedRow: OpencodeFoldedRow = [entry.date, entry.model, entry.tokens.input, entry.tokens.cacheRead, entry.tokens.cacheWrite5m, entry.tokens.cacheWrite1h, entry.tokens.output, entry.cost, entry.via ? 1 : 0]
    rowIndex ??= new Map(rows.map((value, index) => [JSON.stringify(value), index]))
    const key = JSON.stringify(foldedRow)
    let rowSlot = rowIndex.get(key)
    if (rowSlot === undefined) { rowSlot = rows.length; rows.push(foldedRow); rowIndex.set(key, rowSlot) }
    ;(state.opencodeFoldedMessages ??= [])[slot] = [rowSlot, typeof entry.updated === 'number' && Number.isFinite(entry.updated) ? entry.updated : null]
    delete messages[id]
  }
  discardUnreferencedFoldedRows(state)
}

// ---- the view ----
// Spend / AgentWindow / AgentView are protocol wire types (src/protocol.ts, T19); imported above and re-exported.

/** The current Claude 5-hour window, worked out from when messages were sent: it opens at the first message after the
 * previous one ended, rounded down to the hour, and lasts five hours. Claude reports no such window itself. */
export function claudeWindow(recent: [number, number, number][], now: number): AgentWindow {
  let start: number | null = null
  for (const [minute] of recent) {
    const t = minute * 60_000
    if (t > now) break
    if (start === null || t >= start + WINDOW_MS) start = Math.floor(t / HOUR) * HOUR
  }
  const active = start !== null && now < start + WINDOW_MS
  let cost = 0
  if (active && start !== null) for (const [minute, c] of recent) if (minute * 60_000 >= start) cost += c
  return { label: '5-hour', minutes: 300, usedPercent: null, resetsAt: active && start !== null ? start + WINDOW_MS : null, active, inferred: true, cost: active ? round4(cost) : null, asOf: null }
}

export function codexWindows(limits: CodexLimits | null, now: number): AgentWindow[] {
  if (!limits) return []
  const mk = (w: CodexWindow | null, label: string, fallbackMinutes: number): AgentWindow | null => {
    if (!w) return null
    const resetsAt = w.r * 1000
    const active = resetsAt > now
    return { label, minutes: w.m || fallbackMinutes, usedPercent: active ? w.p : null, resetsAt: active ? resetsAt : null, active, inferred: false, cost: null, asOf: limits.t }
  }
  return [mk(limits.primary, '5-hour', 300), mk(limits.secondary, 'Weekly', 10080)].filter((w): w is AgentWindow => w !== null)
}

/** A plan as the panel shows it: "plus" gives "Plus", "max 20x" stays as it is. */
function planLabel(plan: string | null): string | null {
  const p = (plan ?? '').trim()
  return p ? p.charAt(0).toUpperCase() + p.slice(1) : null
}

/** `real` is Claude's own report of its limits, when it was asked for; without it the 5-hour window is worked out. */
export function agentView(state: AgentState, kind: AgentKind, now: number, real?: ClaudeLimits | null, extraWindows?: AgentWindow[]): AgentView {
  const days = state.days[kind] ?? {}
  // One fold supplies every figure: the five period spends, the retained model breakdown and the days the
  // 14-day zero-filled projection is drawn from. Nothing below prices tokens a second time.
  const fold = foldAgentDays(days, kind, now)
  const spend = (period: 'today' | 'last7d' | 'last30d' | 'month' | 'all'): Spend => {
    const p = fold.periods[period]
    return { cost: p.cost, tokens: p.tokens, unpriced: p.unpriced, via: p.via }
  }
  const retained = new Map(fold.daily.map((d) => [d.date, d]))
  const daily: AgentView['daily'] = []
  for (let i = 13; i >= 0; i--) {
    const date = daysAgo(now, i)
    const hit = retained.get(date)
    daily.push({ date, cost: hit?.cost ?? 0, tokens: hit?.tokens ?? 0 })
  }
  // Models over the last 30 days, biggest first; the legacy fields stop at six and hide `via`/`unpriced`.
  const models = fold.periods.last30d.models.slice(0, 6).map((m) => ({ model: m.model, cost: m.cost, tokens: m.tokens, share: m.share }))
  return {
    kind,
    name: NAMES[kind],
    hasData: fold.days > 0,
    today: spend('today'),
    last7d: spend('last7d'),
    last30d: spend('last30d'),
    all: spend('all'),
    month: spend('month'),
    daily,
    models,
    unpricedModels: fold.periods.last30d.unpricedModels,
    trackedSince: fold.trackedSince,
    insights: fold,
    plan: planLabel(kind === 'codex' ? state.limits?.plan ?? null : kind === 'claude' ? real?.plan ?? null : null),
    windows: kind === 'claude' ? (real ? claudeWindows(real, state.recent, now) : Object.keys(days).length ? [claudeWindow(state.recent, now)] : []) : kind === 'codex' ? codexWindows(state.limits, now) : extraWindows ?? [],
  }
}

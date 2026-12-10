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
  files: Record<string, FileState>
  scannedAt: number | null
}

export const emptyState = (): AgentState => ({ v: 1, days: Object.fromEntries(AGENT_KINDS.map((k) => [k, {}])) as Record<AgentKind, AgentDays>, recent: [], limits: null, seen: [], seenEpochs: {}, opencodeMigrated: 1, files: {}, scannedAt: null })

const HOUR = 3_600_000
export const KEEP_DAYS = 120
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
/** The state from its pieces, or null when they do not make a whole one. */
export function unpackState(parts: string[]): AgentState | null {
  try {
    const o = JSON.parse(parts.join('')) as AgentState
    if (!o || o.v !== 1 || !o.days || !o.files) return null
    // A state saved before an agent existed has no days for it.
    for (const k of AGENT_KINDS) o.days[k] ??= {}
    return o
  } catch {
    return null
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
  constructor(flat: number[]) { for (let i = 0; i + 1 < flat.length; i += 2) this.m.set(flat[i], flat[i + 1]) }
  /** True when this hash was already counted; remembers it otherwise. */
  has(key: number, t: number): boolean {
    if (this.m.has(key)) return true
    this.m.set(key, Math.floor(t / HOUR))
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
  if (kind === 'claude') {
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
  const cut = Math.floor(now / 60_000) - RECENT_MINUTES
  state.recent = state.recent.filter((r) => r[0] >= cut).sort((a, b) => a[0] - b[0])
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


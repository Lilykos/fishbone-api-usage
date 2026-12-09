// Claude Code and Codex usage, worked out from the session files they keep on this machine. Pure: no file access
// here (src/node/agent-scan.ts reads the files and feeds lines in). Money is an estimate: the tokens priced at API
// list prices (src/core/prices.ts), which is not what a subscription costs.
import { claudeWindows, type ClaudeLimits } from './claude-limits'
import { PRICES, type Price } from './prices'

export type AgentKind = 'claude' | 'codex' | 'opencode' | 'omp'
export const AGENT_KINDS: readonly AgentKind[] = ['claude', 'codex', 'opencode', 'omp']
/** Agents that write the cost of each message themselves, so no price list is needed for them. */
export const REPORTED: readonly AgentKind[] = ['opencode', 'omp']
/** Providers whose spend is already in the OpenRouter or DeepSeek account totals. */
export const ACCOUNT_PROVIDERS = ['openrouter', 'deepseek']

export interface Tokens {
  /** Input tokens that were not served from the cache. */
  input: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  /** Output tokens, reasoning included. */
  output: number
}
export interface DayModel extends Tokens {
  /** Messages (Claude, OpenCode, OMP) or usage updates (Codex) counted. */
  n: number
  /** The cost the agent wrote down itself (OpenCode, OMP), in dollars. */
  c?: number
  /** The part of `c` that went through an OpenRouter or DeepSeek key, and is so already in that account's spend. */
  v?: number
}
/** UTC date -> model -> totals. */
export type AgentDays = Record<string, Record<string, DayModel>>

export interface CodexWindow { p: number; m: number; r: number }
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
}

export interface AgentState {
  v: 1
  days: Record<AgentKind, AgentDays>
  /** Claude, the last day or so: [minute since epoch, cost of that minute, tokens], to find the current 5-hour window. */
  recent: [number, number, number][]
  limits: CodexLimits | null
  /** Hashes of messages seen in the last three days, flat as [hash, hour, hash, hour, ...], so a copied transcript counts once. */
  seen: number[]
  files: Record<string, FileState>
  scannedAt: number | null
}

export const emptyState = (): AgentState => ({ v: 1, days: { claude: {}, codex: {}, opencode: {}, omp: {} }, recent: [], limits: null, seen: [], files: {}, scannedAt: null })

const HOUR = 3_600_000
const DAY = 24 * HOUR
export const KEEP_DAYS = 120
const SEEN_HOURS = 72
const RECENT_MINUTES = 26 * 60
export const WINDOW_MS = 5 * HOUR

// ---- prices ----

/** "anthropic/claude-opus-4-1-20250805[1m]" and "claude-opus-4-1" are the same model. */
export function normalizeModel(raw: string): string {
  return raw.trim().toLowerCase().replace(/^[a-z_]+\//, '').replace(/\[[^\]]*\]$/, '').replace(/@.*$/, '').replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')
}

/** The list price of a model, or null when it has none. A trailing variant such as "-high" falls back to the base model. */
export function priceOf(model: string): Price | null {
  let name = normalizeModel(model)
  for (let i = 0; i < 3 && name; i++) {
    const hit = PRICES[name]
    if (hit) return hit
    const cut = name.lastIndexOf('-')
    if (cut < 0) break
    name = name.slice(0, cut)
  }
  return null
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000
export const sumTokens = (t: Tokens): number => t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output
export const costOf = (t: Tokens, p: Price): number => round4((t.input * p[0] + t.output * p[1] + t.cacheRead * p[2] + t.cacheWrite5m * p[3] + t.cacheWrite1h * p[4]) / 1e6)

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

const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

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
  const w5 = int(cc?.ephemeral_5m_input_tokens), w1 = int(cc?.ephemeral_1h_input_tokens)
  const created = int(u.cache_creation_input_tokens)
  const tokens: Tokens = { input: int(u.input_tokens), cacheRead: int(u.cache_read_input_tokens), cacheWrite5m: cc ? w5 : created, cacheWrite1h: cc ? w1 : 0, output: int(u.output_tokens) }
  if (sumTokens(tokens) === 0) return null
  const id = typeof m.id === 'string' ? m.id : ''
  return { t, date: new Date(t).toISOString().slice(0, 10), model, tokens, key: id ? hash32(`${id}:${typeof o.requestId === 'string' ? o.requestId : ''}`) : null }
}

const money = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const goesViaAccount = (provider: unknown): boolean => typeof provider === 'string' && ACCOUNT_PROVIDERS.includes(provider.toLowerCase())

/**
 * One OMP session line (the same format as Pi's): an assistant message with its token counts and the cost OMP worked out.
 * Null for any other line. The line's own id is its key, so a session copied into a new file counts once.
 */
export function parsePi(line: unknown): UsageEvent | null {
  const o = obj(line)
  const m = obj(o?.message)
  if (!o || o.type !== 'message' || !m || m.role !== 'assistant') return null
  const u = obj(m.usage)
  if (!u) return null
  const tokens: Tokens = { input: int(u.input), cacheRead: int(u.cacheRead), cacheWrite5m: int(u.cacheWrite), cacheWrite1h: 0, output: int(u.output) }
  if (sumTokens(tokens) === 0) return null
  const t = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : typeof m.timestamp === 'number' ? m.timestamp : NaN
  if (!Number.isFinite(t)) return null
  const cost = money(obj(u.cost)?.total)
  const model = typeof m.model === 'string' && m.model ? m.model : 'unknown'
  return { t, date: new Date(t).toISOString().slice(0, 10), model, tokens, key: typeof o.id === 'string' ? hash32('pi:' + o.id) : null, cost, via: goesViaAccount(m.provider) }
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
  const tokens: Tokens = { input: int(row.input), cacheRead: int(row.cacheRead), cacheWrite5m: int(row.cacheWrite), cacheWrite1h: 0, output: int(row.output) + int(row.reasoning) }
  if (sumTokens(tokens) === 0) return null
  const model = row.modelId ? row.modelId : 'unknown'
  return { t: row.ms, date: new Date(row.ms).toISOString().slice(0, 10), model, tokens, key: hash32('opencode:' + row.id), cost: money(row.cost), via: goesViaAccount(row.providerId) }
}

export interface CodexStep { event: UsageEvent | null; limits: CodexLimits | null }

/**
 * One Codex session line. Codex reports cumulative token totals, so each update's delta from the previous one is
 * what that stretch of the session used; `st` carries the previous totals and the current model from line to line.
 */
export function codexStep(st: FileState, line: unknown): CodexStep {
  const none: CodexStep = { event: null, limits: null }
  const o = obj(line)
  const p = obj(o?.payload)
  if (!o || !p) return none
  if (o.type === 'turn_context') {
    if (typeof p.model === 'string' && p.model) st.m = p.model
    return none
  }
  if (o.type !== 'event_msg' || p.type !== 'token_count') return none
  const t = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
  if (!Number.isFinite(t)) return none
  let limits: CodexLimits | null = null
  const rl = obj(p.rate_limits)
  if (rl) {
    const win = (w: unknown): CodexWindow | null => { const x = obj(w); return x && typeof x.used_percent === 'number' && typeof x.resets_at === 'number' ? { p: x.used_percent, m: int(x.window_minutes), r: x.resets_at } : null }
    const primary = win(rl.primary), secondary = win(rl.secondary)
    if (primary || secondary) limits = { t, plan: typeof rl.plan_type === 'string' ? rl.plan_type : null, primary, secondary }
  }
  const total = obj(obj(p.info)?.total_token_usage)
  if (!total) return { event: null, limits }
  const cur: [number, number, number] = [int(total.input_tokens), int(total.cached_input_tokens), int(total.output_tokens)]
  const prev = st.p ?? [0, 0, 0]
  st.p = cur
  const d = [cur[0] - prev[0], cur[1] - prev[1], cur[2] - prev[2]]
  // A total that went down means the counter restarted: nothing to add for this update.
  if (d.some((x) => x < 0) || d[0] + d[2] === 0) return { event: null, limits }
  const cached = Math.min(d[1], d[0])
  const tokens: Tokens = { input: d[0] - cached, cacheRead: cached, cacheWrite5m: 0, cacheWrite1h: 0, output: d[2] }
  return { event: { t, date: new Date(t).toISOString().slice(0, 10), model: st.m || 'unknown', tokens, key: null }, limits }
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

export function addEvent(state: AgentState, kind: AgentKind, e: UsageEvent): void {
  const day = (state.days[kind][e.date] ??= {})
  const row = (day[e.model] ??= { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, n: 0 })
  row.input += e.tokens.input; row.cacheRead += e.tokens.cacheRead; row.cacheWrite5m += e.tokens.cacheWrite5m
  row.cacheWrite1h += e.tokens.cacheWrite1h; row.output += e.tokens.output; row.n++
  if (e.cost !== undefined) {
    row.c = round4((row.c ?? 0) + e.cost)
    if (e.via) row.v = round4((row.v ?? 0) + e.cost)
  }
  if (kind === 'claude') {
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
    // The 5-hour window is Claude's. The remembered hashes are just numbers that expire in three days.
    if (state.recent.length || state.seen.length) had = true
    state.recent = []
    state.seen = []
  } else if (state.limits) {
    state.limits = null
    had = true
  }
  return had
}

/** Keeps only what is still useful: old days, old minutes and old message hashes go. */
export function prune(state: AgentState, now: number): void {
  const oldest = new Date(now - KEEP_DAYS * DAY).toISOString().slice(0, 10)
  for (const kind of ['claude', 'codex'] as const) for (const d of Object.keys(state.days[kind])) if (d < oldest) delete state.days[kind][d]
  const cut = Math.floor(now / 60_000) - RECENT_MINUTES
  state.recent = state.recent.filter((r) => r[0] >= cut).sort((a, b) => a[0] - b[0])
}

// ---- the view ----

export interface Spend {
  cost: number
  tokens: number
  /** Tokens of models with no price, which the cost leaves out. */
  unpriced: number
  /** Of `cost`, what went through an OpenRouter or DeepSeek key (OpenCode, OMP): already in that account's spend. */
  via: number
}
export interface AgentWindow {
  label: string
  minutes: number
  /** Percent of the window used, when the agent reports it (Codex); null when only inferred. */
  usedPercent: number | null
  /** When the window resets, ms; null when none is running. */
  resetsAt: number | null
  active: boolean
  /** Worked out from activity here, not reported by the agent. */
  inferred: boolean
  /** Estimated cost so far in this window (inferred windows). */
  cost: number | null
  /** When the agent last reported it (ms), for reported windows. */
  asOf: number | null
}
export interface AgentView {
  kind: AgentKind
  name: string
  /** Any usage found at all. */
  hasData: boolean
  today: Spend
  last7d: Spend
  /** The last 30 days, today included. */
  last30d: Spend
  /** Every day kept (up to 120 days for Claude and Codex), since `trackedSince`. */
  all: Spend
  month: Spend
  daily: { date: string; cost: number; tokens: number }[]
  models: { model: string; cost: number | null; tokens: number; share: number }[]
  unpricedModels: string[]
  trackedSince: string | null
  plan: string | null
  windows: AgentWindow[]
}

const NAMES: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', omp: 'OMP' }

function spendOf(days: AgentDays, from: string, to: string, reported = false): Spend {
  const out: Spend = { cost: 0, tokens: 0, unpriced: 0, via: 0 }
  for (const [date, models] of Object.entries(days)) {
    if (date < from || date > to) continue
    for (const [model, row] of Object.entries(models)) {
      const tok = sumTokens(row)
      out.tokens += tok
      if (reported) {
        out.cost += row.c ?? 0
        out.via += row.v ?? 0
        continue
      }
      const price = priceOf(model)
      if (price) out.cost += costOf(row, price)
      else out.unpriced += tok
    }
  }
  out.cost = round4(out.cost)
  out.via = round4(out.via)
  return out
}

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
export function planLabel(plan: string | null): string | null {
  const p = (plan ?? '').trim()
  return p ? p.charAt(0).toUpperCase() + p.slice(1) : null
}

/** `real` is Claude's own report of its limits, when it was asked for; without it the 5-hour window is worked out. */
export function agentView(state: AgentState, kind: AgentKind, now: number, real?: ClaudeLimits | null, extraWindows?: AgentWindow[]): AgentView {
  const days = state.days[kind] ?? {}
  const reported = REPORTED.includes(kind)
  const date = (offset: number): string => new Date(now - offset * DAY).toISOString().slice(0, 10)
  const today = date(0)
  const dates = Object.keys(days).sort()
  const daily: AgentView['daily'] = []
  for (let i = 13; i >= 0; i--) { const d = date(i); const s = spendOf(days, d, d, reported); daily.push({ date: d, cost: s.cost, tokens: s.tokens }) }
  // Models over the last 30 days, biggest first.
  const byModel = new Map<string, Tokens & { c: number }>()
  for (const [d, models] of Object.entries(days)) {
    if (d < date(29)) continue
    for (const [model, row] of Object.entries(models)) {
      const key = reported ? model : normalizeModel(model)
      const cur = byModel.get(key) ?? { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, c: 0 }
      cur.input += row.input; cur.cacheRead += row.cacheRead; cur.cacheWrite5m += row.cacheWrite5m; cur.cacheWrite1h += row.cacheWrite1h; cur.output += row.output
      cur.c += row.c ?? 0
      byModel.set(key, cur)
    }
  }
  const rows = [...byModel.entries()].map(([model, t]) => {
    if (reported) return { model, cost: round4(t.c), tokens: sumTokens(t) }
    const p = priceOf(model)
    return { model, cost: p ? costOf(t, p) : null, tokens: sumTokens(t) }
  })
  const total = rows.reduce((a, r) => a + (r.cost ?? 0), 0) || 1
  rows.sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.tokens - a.tokens)
  return {
    kind,
    name: NAMES[kind],
    hasData: dates.length > 0,
    today: spendOf(days, today, today, reported),
    last7d: spendOf(days, date(6), today, reported),
    last30d: spendOf(days, date(29), today, reported),
    all: spendOf(days, '0000-00-00', today, reported),
    month: spendOf(days, today.slice(0, 7) + '-01', today, reported),
    daily,
    models: rows.slice(0, 6).map((r) => ({ ...r, share: r.cost == null ? 0 : r.cost / total })),
    unpricedModels: rows.filter((r) => r.cost == null).map((r) => r.model),
    trackedSince: dates[0] ?? null,
    plan: planLabel(kind === 'codex' ? state.limits?.plan ?? null : kind === 'claude' ? real?.plan ?? null : null),
    windows: kind === 'claude' ? (real ? claudeWindows(real, state.recent, now) : Object.keys(days).length ? [claudeWindow(state.recent, now)] : []) : kind === 'codex' ? codexWindows(state.limits, now) : extraWindows ?? [],
  }
}

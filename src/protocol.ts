// The contract between panel/index.html, src/worker.ts and src/core/*. Pure types, no runtime.
// Money is USD. Dates are 'YYYY-MM-DD' (UTC). Tokens and counts are integers.
import type { AgentKind, AgentView } from './core/agents'

export type Range = '7d' | '30d' | 'all'
/** The spans every source can be asked about: today, the last 7 or 30 days (today included), or everything on record. */
export type Period = 'today' | '7d' | '30d' | 'all'
export type Measure = 'cost' | 'tokens'
export type ExportKind = 'daily' | 'models' | 'keys'
export interface CsvExport { suggestedName: string; mimeType: string; data: string }

/** One /activity row, normalised. `date` is the first 10 chars of the API's date string. */
export interface DayRow {
  date: string
  model: string
  endpoint: string
  usage: number
  byokUsage: number
  requests: number
  prompt: number
  completion: number
  reasoning: number
  cached: number
}

export interface KeyInfo {
  hash: string
  name: string
  label: string
  disabled: boolean
  limit: number | null
  limitRemaining: number | null
  usage: number
  usageDaily: number
  usageWeekly: number
  usageMonthly: number
  /** OpenRouter may leave these out. */
  byokUsage?: number
  byokUsageDaily?: number
  byokUsageWeekly?: number
  byokUsageMonthly?: number
  limitReset?: 'daily' | 'weekly' | 'monthly' | null
  includeByokInLimit?: boolean
  expiresAt?: string | null
  lastUsedAt: string | null
}

/** A key as shown in the report: its totals plus its spend for the active range. */
export interface ReportKey extends KeyInfo {
  /** Spend in the range (USD): rolling completed days for 7d/30d, lifetime for 'all'; null while not yet fetched. */
  spend: number | null
  /** The same figure for every range, so the Keys view can switch range without a new report. */
  spendByRange: Record<Range, number | null>
  /** The agent or app the person says uses this key (their own label, e.g. "Claude Code"); null when untagged. */
  agent: string | null
  health: {
    expiry: 'expired' | 'expiring' | null
    limit: 'exhausted' | 'near' | null
    usedFraction: number | null
  }
}

export interface Balance {
  /** Credits left, USD. */
  remaining: number
  /** Mean daily credit spend over the last 7 completed UTC days; excludes external BYOK costs. */
  burnPerDay: number | null
  /** remaining / burnPerDay, or null when burn is 0 or unknown. */
  daysLeft: number | null
}

export interface Tiles {
  spend: number
  today: number
  tokensIn: number
  tokensOut: number
  reasoning: number
  requests: number
  /** spend / requests, or null when there are no requests. */
  avgCostPerRequest: number | null
  /** cached / prompt in 0..1, or null when there are no prompt tokens. */
  cacheHitRate: number | null
  /** Spend so far this UTC month: completed days from the stored history plus today's key totals. Ignores the range. */
  monthToDate: number
  /** Spend for each period: today from key totals; 7d and 30d include today; all is a lifetime lower bound from keys and retained activity. */
  periods: Record<Period, number>
  /** monthToDate plus the recent daily burn for the rest of the month; null when there is no history to project from. */
  monthProjected: number | null
}

export interface TokenMix {
  cachedPrompt: number
  uncachedPrompt: number
  /** Completion tokens; reasoning tokens are counted inside them. */
  completion: number
  reasoning: number
}

export interface DailyBar {
  date: string
  /** Total for the active measure (cost or tokens). */
  total: number
  /** Every model used that day, by value in the active measure. Empty for today (no per-model data yet). */
  byModel: Record<string, number>
  /** That day's token mix. All zeros for today. */
  mix: TokenMix
  /** True for today: built from key totals, not /activity. */
  partial: boolean
}

export interface Ranked {
  name: string
  cost: number
  /** Cost in the preceding equal period; null without enough comparison history. */
  previousCost: number | null
  requests: number
  prompt: number
  completion: number
  reasoning: number
  cached: number
  /** cost per 1M (prompt + completion) tokens, or null. */
  costPerMTok: number | null
  /** Value in the active measure for each non-partial day in `Report.daily`, in order (for sparklines). */
  series: number[]
}

export interface Report {
  generatedAt: number
  range: Range
  measure: Measure
  balance: Balance
  tiles: Tiles
  monthlyBudgetUsd: number
  comparison: { days: number; current: number; previous: number; changePercent: number | null } | null
  daily: DailyBar[]
  models: Ranked[]
  keys: ReportKey[]
  /** Token mix for the range: cached prompt, uncached prompt, completion, reasoning. */
  mix: TokenMix
  /** Daily cost and tokens (prompt + completion) for the heatmap (all stored history, ignores range). */
  heatmap: { date: string; cost: number; tokens: number }[]
  /** Today's credit-balance snapshots for the intraday line: t = ms epoch, remaining = USD. */
  intraday: { t: number; remaining: number }[]
  /** Days of history we hold (from first stored day to yesterday). */
  historyDays: number
  /** Set when the last refresh failed; the report is then served from cache. */
  stale: { since: number; error: string } | null
}

/** What can be worked out about a DeepSeek balance from the readings kept: all estimates. */
export interface DeepSeekStats {
  spent7d: number | null
  /** The last 30 UTC days, including today; null before any reading is recorded. */
  spent30d: number | null
  /** Spend in the retained daily records, not necessarily the lifetime total. */
  spentAll: number | null
  spentMonth: number | null
  toppedUp30d: number
  projectedMonth: number | null
  daily: { date: string; spent: number }[]
  /** The oldest retained day, which may be later than when tracking began. */
  trackedSince: string | null
  runsOutOn: string | null
}

/** The optional DeepSeek account, or null in requests when no DeepSeek key is saved. */
export interface DeepSeekView {
  /** The saved key, masked (e.g. sk-…cdef). */
  label: string
  /** DeepSeek's own flag: whether the balance is enough for API calls. Null before the first reading. */
  available: boolean | null
  balances: {
    currency: string
    total: number
    granted: number
    toppedUp: number
    /** Mean daily spend from balance snapshots over the last 7 days; null with under 12 hours of history. */
    burnPerDay: number | null
    daysLeft: number | null
    /** How much the balance dropped since UTC midnight, ignoring top-ups; null before today's first reading. */
    spentToday: number | null
    /** The last two weeks of readings, oldest first, at most 48 points, for a sparkline. */
    history: { t: number; total: number }[]
    stats: DeepSeekStats
  }[]
  /** When the balance was last read, ms epoch. */
  updatedAt: number | null
  /** The last failure reading the balance, in plain English; null when the last read worked. */
  error: string | null
  /** True when DeepSeek rejected the saved key. */
  authFailed: boolean
}

export interface Status {
  /** At least one account is connected: OpenRouter, DeepSeek or both. Either alone is enough. */
  configured: boolean
  /** Which accounts have a saved key. The two are equals; neither needs the other. */
  accounts: { openrouter: boolean; deepseek: boolean }
  /** OpenRouter's masked label for the stored management key (e.g. sk-or-v1-abc...xyz), or null. */
  keyLabel: string | null
  /** Set while a refresh is running. */
  refreshing: boolean
  lastRefreshAt: number | null
  lastError: string | null
}

export type BannerColor = 'purple' | 'gold' | 'teal' | 'rose' | 'graphite'
/** The credits at the top: quietly in the header (the default), or in the coloured banner. */
export type BannerStyle = 'quiet' | 'coloured'

/** Options the person can change in the panel's settings view. Mirrors the manifest's `contributes.settings`. */
export interface Settings {
  refreshMinutes: number
  /** Notify when credits left drop below this (USD). 0 = off. */
  lowBalanceUsd: number
  /** Notify once per UTC day when today's spend passes this (USD). 0 = off. */
  dailyBudgetUsd: number
  /** Warn when actual or projected UTC-month spend exceeds this; 0 = off. */
  monthlyBudgetUsd: number
  /** Show desktop notifications for balance and budget alerts. */
  notifications: boolean
  /** Count BYOK (bring your own key) usage in spend figures. */
  includeByok: boolean
  /** Quiet header (default) or the coloured credits banner. */
  bannerStyle: BannerStyle
  /** The credits banner's colour. */
  bannerColor: BannerColor
  /** A bold, saturated banner instead of the quiet gradient. */
  bannerVivid: boolean
  /** Read the Claude Code session files on this machine to estimate what it costs, and ask Anthropic for its limits. */
  claudeUsage: boolean
  /** Read the Codex session files on this machine to estimate what it costs and show its limits. */
  codexUsage: boolean
  /** Show OpenCode: what it costs from its database, and your OpenCode Go limits (asked of OpenCode with its own sign-in). */
  opencodeUsage: boolean
  /** Show OMP: what it costs from its session files. */
  ompUsage: boolean
  /** Show OpenRouter. Off hides it everywhere and leaves it out of every total and alert; the key stays saved. */
  showOpenrouter: boolean
  /** Show DeepSeek, the same way. */
  showDeepseek: boolean
}

/** Claude Code and Codex usage read from this machine's session files. Each is read only when its own setting is on. */
export interface AgentsView {
  /** Which agents are being read. */
  enabled: Record<AgentKind, boolean>
  /** Which agents have anything on this machine; one that does not has no tab. */
  present: Record<AgentKind, boolean>
  /** Set while the session files are being read, in bytes read and bytes to read; the first read of a long history takes a minute or so. */
  scanning: { done: number; total: number } | null
  scannedAt: number | null
  error: string | null
  /** One view for each agent that is on. */
  agents: AgentView[]
  /** Why Claude's own limits could not be read just now; null when they were, or are still being asked for. */
  limitsError: string | null
  /** OpenCode Go: why its limits could not be read just now, and whether there is simply no Go subscription to read. */
  go: { error: string | null; none: boolean }
  /** Why an agent could not be read at all, by agent. */
  notes: Partial<Record<AgentKind, string>>
}

declare module 'orca' {
  interface PluginRequests {
    'status.get': { output: Status }
    /** Verifies the management key against OpenRouter, then stores it and refreshes. */
    'keys.save': {
      input: { mgmtKey: string }
      output: { ok: true; label: string } | { ok: false; error: string }
    }
    /** Re-verifies the stored management key. */
    'connection.test': { output: { ok: true; label: string } | { ok: false; error: string } }
    'keys.clear': { output: { ok: true } }
    'settings.get': { output: Settings }
    /** Validates and stores the given fields (clamping numbers), answers the full settings. */
    'settings.set': { input: Partial<Settings>; output: Settings }
    'report.get': { input: { range: Range; measure: Measure }; output: Report | null }
    /** Tags a key with the agent or app that uses it (trimmed, at most 40 characters); null or blank clears it. */
    'key.setAgent': { input: { hash: string; agent: string | null }; output: { ok: true; agent: string | null } }
    'export.csv': { input: { range: Range; kind: ExportKind }; output: CsvExport }
    /** Claude Code and Codex usage, when the setting is on. */
    'agents.get': { output: AgentsView }
    /** Reads whatever is new in the session files now. */
    'agents.scan': { output: { ok: true } }
    'refresh': { output: { ok: true } | { ok: false; error: string } }
    /** The DeepSeek account, or null when no DeepSeek key is saved. */
    'deepseek.get': { output: DeepSeekView | null }
    /** Verifies a DeepSeek API key by reading its balance, then stores it. */
    'deepseek.save': { input: { apiKey: string }; output: { ok: true; label: string } | { ok: false; error: string } }
    /** Re-reads the balance with the stored DeepSeek key; a success also records the reading. */
    'deepseek.test': { output: { ok: true } | { ok: false; error: string } }
    /** Forgets the DeepSeek key and everything read with it. */
    'deepseek.clear': { output: { ok: true } }
  }
  interface PluginPanelEvents {
    /** The worker finished a refresh; the panel should call report.get again. */
    'report.changed': { at: number }
    'settings.changed': { at: number }
    'status.changed': Status
    /** The worker read more of the Claude Code and Codex session files; the panel should call agents.get again. */
    'agents.changed': { at: number }
  }
}

// Claude's own 5-hour and weekly limits, as Anthropic reports them for a Claude subscription.
// This file only reads what came back; fetching it is in src/node/claude-limits.ts.
import type { AgentWindow } from './agents'

/** One limit as Anthropic reports it. */
export interface ClaudeLimit { label: string; minutes: number; /** Percent used, 0 to 100. */ p: number; /** When it resets, ms; null while nothing is counting. */ r: number | null }
export interface ClaudeLimits { /** When it was read, ms. */ at: number; limits: ClaudeLimit[]; /** The plan on the Claude sign-in, e.g. "Max 20x"; null when it does not say. */ plan: string | null }

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

/** A reset time that is either epoch seconds, epoch milliseconds or an ISO date. */
function resetMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e10 ? v : v * 1000
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return n > 1e10 ? n : n * 1000
    const t = Date.parse(v)
    return Number.isNaN(t) ? null : t
  }
  return null
}

const KNOWN: [string, string, number][] = [
  ['five_hour', '5-hour', 300],
  ['seven_day', 'Weekly', 10080],
  ['seven_day_sonnet', 'Weekly · Sonnet', 10080],
  ['seven_day_opus', 'Weekly · Opus', 10080],
]

/** The limits in the usage reply, or null when it has neither the 5-hour nor the weekly one. */
export function parseUsage(body: unknown, at: number): ClaudeLimits | null {
  const o = obj(body)
  if (!o) return null
  const limits: ClaudeLimit[] = []
  for (const [key, label, minutes] of KNOWN) {
    const w = obj(o[key])
    const used = typeof w?.utilization === 'number' ? w.utilization : typeof w?.used_percentage === 'number' ? w.used_percentage : null
    if (!w || used === null || !Number.isFinite(used)) continue
    limits.push({ label, minutes, p: Math.min(100, Math.max(0, used)), r: resetMs(w.resets_at) })
  }
  return limits.some((l) => l.minutes === 300 || l.label === 'Weekly') ? { at, limits, plan: null } : null
}

/** "max" and "default_claude_max_20x" give "Max 20x"; "pro" gives "Pro". Null when the sign-in names no plan. */
export function claudePlan(subscriptionType: unknown, rateLimitTier: unknown): string | null {
  const type = typeof subscriptionType === 'string' ? subscriptionType.trim() : ''
  if (!type) return null
  const name = type.charAt(0).toUpperCase() + type.slice(1).toLowerCase()
  const mult = typeof rateLimitTier === 'string' ? /(\d+)x\b/i.exec(rateLimitTier)?.[1] : undefined
  return mult ? `${name} ${mult}x` : name
}

/** The access token in what Claude Code stores for its sign-in, when it stops working, and the plan it names. Nothing else is kept. */
export function parseCredentials(text: string): { token: string; expiresAt: number | null; plan: string | null } | null {
  try {
    const o = obj(JSON.parse(text))
    const c = obj(o?.claudeAiOauth)
    const token = typeof c?.accessToken === 'string' ? c.accessToken.trim() : ''
    if (!token) return null
    const exp = typeof c?.expiresAt === 'number' && Number.isFinite(c.expiresAt) ? c.expiresAt : null
    return { token, expiresAt: exp, plan: claudePlan(c?.subscriptionType, c?.rateLimitTier) }
  } catch {
    return null
  }
}

/** The limits as the panel shows them. The 5-hour one also gets what was spent in it, from the session files. */
export function claudeWindows(l: ClaudeLimits, recent: [number, number, number][], now: number): AgentWindow[] {
  return l.limits.map((x) => {
    const active = x.r !== null && x.r > now
    let cost: number | null = null
    if (active && x.minutes === 300 && x.r !== null) {
      const start = x.r - x.minutes * 60_000
      cost = Math.round(recent.reduce((sum, [minute, c]) => (minute * 60_000 >= start ? sum + c : sum), 0) * 1e4) / 1e4
    }
    // A limit that is not counting (no reset time) has nothing used; one whose reset has passed is stale.
    const idle = x.r === null
    return { label: x.label, minutes: x.minutes, usedPercent: active ? x.p : idle ? 0 : null, resetsAt: active ? x.r : null, active: active || idle, inferred: false, cost, asOf: l.at }
  })
}

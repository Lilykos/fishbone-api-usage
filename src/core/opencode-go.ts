// How much of an OpenCode Go subscription's limits is used, from OpenCode's documented usage endpoint:
// GET https://opencode.ai/inference/go/v1/usage with the person's OpenCode sign-in (or a Go API key) as a bearer token. It answers with one meter for the
// rolling 5-hour limit, the weekly one and the monthly one: percent used, and when each resets. It carries no plan or balance.
import type { AgentWindow } from './agents'

const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'

export interface GoMeter {
  label: string
  minutes: number
  /** Percent of the limit used, 0 to 100. */
  p: number
  /** When it resets, ms; null when the reply gave none. */
  r: number | null
  /** The limit is used up. */
  limited: boolean
}
export interface GoUsage { at: number; meters: GoMeter[] }
export type GoResult = { ok: true; usage: GoUsage } | { ok: false; error: string; rejected: boolean }

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
const KNOWN: [string, string, number][] = [['rolling', '5-hour', 300], ['weekly', 'Weekly', 10080], ['monthly', 'Monthly', 43200]]

/** The meters in the usage reply, or null when it has none. */
export function parseGoUsage(body: unknown, at: number): GoUsage | null {
  const u = obj(obj(body)?.usage)
  if (!u) return null
  const meters: GoMeter[] = []
  for (const [key, label, minutes] of KNOWN) {
    const m = obj(u[key])
    if (!m || typeof m.percent !== 'number' || !Number.isFinite(m.percent)) continue
    const r = typeof m.resetsAt === 'string' ? Date.parse(m.resetsAt) : NaN
    meters.push({ label, minutes, p: Math.min(100, Math.max(0, m.percent)), r: Number.isNaN(r) ? null : r, limited: m.status === 'rate-limited' })
  }
  return meters.length ? { at, meters } : null
}

/** The meters as the panel shows them: percent used and the reset, like any other limit. */
export function goWindows(u: GoUsage, now: number): AgentWindow[] {
  return u.meters.map((m) => {
    const active = m.r === null || m.r > now
    return { label: m.label, minutes: m.minutes, usedPercent: active ? (m.limited ? 100 : m.p) : null, resetsAt: active ? m.r : null, active, inferred: false, cost: null, asOf: u.at }
  })
}

export interface GoLogin { token: string; expiresAt: number | null }

/**
 * The token inside what OpenCode keeps for its sign-in: `{type:'oauth', access, expires}` for a browser or device
 * sign-in, `{type:'api', key}` for a pasted key. Anything else gives null. `value` is the stored JSON text or object.
 */
export function parseGoLogin(value: unknown): GoLogin | null {
  let v: unknown = value
  if (typeof v === 'string') { try { v = JSON.parse(v) } catch { return null } }
  const o = obj(v)
  if (!o) return null
  if (o.type === 'api' && typeof o.key === 'string' && o.key.trim()) return { token: o.key.trim(), expiresAt: null }
  if (o.type === 'oauth' && typeof o.access === 'string' && o.access.trim()) {
    const e = typeof o.expires === 'number' && Number.isFinite(o.expires) && o.expires > 0 ? o.expires : null
    return { token: o.access.trim(), expiresAt: e === null ? null : e < 1e11 ? e * 1000 : e }
  }
  return null
}

/** Asks for the meters. Never throws, and never puts the token in what it returns. */
export async function fetchGoUsage(key: string, now: number, doFetch: typeof fetch = (i, init) => fetch(i, init)): Promise<GoResult> {
  const fail = (error: string, rejected = false): GoResult => ({ ok: false, error, rejected })
  let res: Response
  try {
    res = await doFetch(USAGE_URL, { method: 'GET', headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
  } catch {
    return fail("Can't reach OpenCode. Check your internet connection.")
  }
  if (res.status === 401) return fail("OpenCode didn't accept your sign-in. Use OpenCode once so it renews, then try again.", true)
  if (res.status === 403) return fail('This OpenCode account has no Go subscription.', true)
  if (res.status === 429) return fail('OpenCode asked to slow down. It will try again later.')
  if (!res.ok) return fail('OpenCode could not answer right now.')
  let body: unknown
  try {
    body = await res.json()
  } catch {
    return fail('OpenCode sent something this plugin could not read.')
  }
  const usage = parseGoUsage(body, now)
  return usage ? { ok: true, usage } : fail('OpenCode sent no limits for this account.')
}

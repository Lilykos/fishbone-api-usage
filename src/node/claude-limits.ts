// Asks Anthropic how much of Claude's 5-hour and weekly limits is used, the way Orca's own usage bar does.
// It needs the sign-in Claude Code keeps on this machine: the macOS Keychain item "Claude Code-credentials", or
// ~/.claude/.credentials.json on other systems. The access token is used for the one request and then dropped:
// it is never saved, logged, shown or sent anywhere but api.anthropic.com, and it is never refreshed here (a refresh
// would replace the one Claude Code holds).
// @ts-ignore node typings are not shipped with Orca's types
import { execFile } from 'node:child_process'
// @ts-ignore node typings are not shipped with Orca's types
import { createHash } from 'node:crypto'
// @ts-ignore node typings are not shipped with Orca's types
import { readFile } from 'node:fs/promises'
// @ts-ignore node typings are not shipped with Orca's types
import { homedir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's types
import { join, resolve } from 'node:path'
import { parseCredentials, parseUsage, type ClaudeLimits } from '../core/claude-limits'
import { getJson, type HttpResult } from '../core/http'

declare const process: { env: Record<string, string | undefined>; platform: string }

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const SERVICE = 'Claude Code-credentials'

/** Everything fetchClaudeLimits needs from the machine; only this module reads it. */
interface LimitsDeps {
  now: number
  env?: Record<string, string | undefined>
  home?: string
  platform?: string
  fetch?: typeof fetch
  /** Reads a Keychain item's text, or null when there is none or it may not be read. */
  keychain?: (service: string) => Promise<string | null>
  readFile?: (path: string) => Promise<string>
}

type LimitsResult = { ok: true; limits: ClaudeLimits } | { ok: false; error: string }

const fail = (error: string): LimitsResult => ({ ok: false, error })

function keychainRead(service: string): Promise<string | null> {
  return new Promise((done) => {
    // The first time, macOS asks the person whether this may be read; give them time to answer.
    execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], { timeout: 60_000, maxBuffer: 1 << 20 }, (err: unknown, out: string) => done(err ? null : String(out).trim() || null))
  })
}

/** Where Claude Code keeps its sign-in: the default place, and the one a CLAUDE_CONFIG_DIR gets. */
function sources(env: Record<string, string | undefined>, home: string): { file: string; service: string }[] {
  const dirs = (env.CLAUDE_CONFIG_DIR ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((d) => resolve(d))
  const out = [{ file: join(home, '.claude', '.credentials.json'), service: SERVICE }]
  for (const d of dirs) out.push({ file: join(d, '.credentials.json'), service: `${SERVICE}-${createHash('sha256').update(d.normalize('NFC')).digest('hex').slice(0, 8)}` })
  return out
}

/** Asks for the limits. Never throws, and never puts the token in what it returns. */
export async function fetchClaudeLimits(deps: LimitsDeps): Promise<LimitsResult> {
  const env = deps.env ?? process.env
  const home = deps.home ?? homedir()
  const platform = deps.platform ?? process.platform
  const read = deps.readFile ?? ((p: string) => readFile(p, 'utf8'))
  const keychain = deps.keychain ?? keychainRead
  let cred: { token: string; expiresAt: number | null; plan: string | null } | null = null
  let sawKeychain = false
  for (const src of sources(env, home)) {
    try {
      cred = parseCredentials(await read(src.file))
    } catch { /* no such file */ }
    if (!cred && platform === 'darwin') {
      const text = await keychain(src.service)
      sawKeychain = true
      cred = text ? parseCredentials(text) : null
    }
    if (cred) break
  }
  if (!cred) return fail(sawKeychain ? "Couldn't read Claude Code's sign-in. If macOS asked, choose Allow, then try again. Claude Code needs to be signed in with a Claude subscription." : "Couldn't find Claude Code's sign-in. It needs to be signed in with a Claude subscription.")
  if (cred.expiresAt !== null && cred.expiresAt <= deps.now) return fail('Claude Code\'s sign-in has run out. Use Claude Code once so it renews, then try again.')
  const plan = cred.plan
  const doFetch = deps.fetch ?? ((i: RequestInfo | URL, init?: RequestInit) => fetch(i, init))
  let res!: HttpResult
  try {
    res = await getJson({
      url: USAGE_URL,
      key: cred.token,
      timeoutMs: 10_000,
      headers: { 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.0' },
      fetch: doFetch,
    })
  } finally {
    cred = null
  }
  if (res.kind === 'network') return fail("Couldn't reach Anthropic. Check your connection.")
  if (res.kind === 'unreadable') return fail('Anthropic sent something this plugin could not read.')
  if (res.kind === 'status') {
    if (res.status === 401) return fail("Anthropic didn't accept Claude Code's sign-in. Use Claude Code once so it renews, then try again.")
    if (res.status === 403) return fail("Claude Code's sign-in can't read usage. Sign in to Claude Code again.")
    if (res.status === 429) return fail('Anthropic asked to slow down. It will try again later.')
    return fail('Anthropic could not answer right now.')
  }
  const limits = parseUsage(res.body, deps.now)
  if (limits) limits.plan = plan
  return limits ? { ok: true, limits } : fail('This Claude account has no 5-hour or weekly limit to show. API-key billing has none.')
}

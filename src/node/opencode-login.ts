// Finds the sign-in OpenCode keeps on this machine, to ask OpenCode how much of the Go limits is used.
// OpenCode stores it in its own database (table `credential`, integration "opencode"), or in auth.json in its data folder.
// The token is used for the one request and then dropped: it is never saved, logged, shown or sent anywhere but
// opencode.ai, and it is never renewed here (a renewal would replace the one OpenCode holds).
// @ts-ignore node typings are not shipped with Orca's types
import { readFile } from 'node:fs/promises'
// @ts-ignore node typings are not shipped with Orca's types
import { dirname, join } from 'node:path'
import { parseGoLogin, type GoLogin } from '../core/opencode-go'
import { opencodeDbs } from './agent-scan'

export type LoginResult = { ok: true; login: GoLogin } | { ok: false; error: string; none: boolean }

const NONE: LoginResult = { ok: false, error: 'No OpenCode sign-in found on this machine.', none: true }

async function fromDb(path: string): Promise<GoLogin[]> {
  // @ts-ignore node:sqlite needs Node 22.5 or newer and has no typings here
  const sqlite: any = await import('node:sqlite').catch(() => null)
  if (!sqlite) return []
  const out: GoLogin[] = []
  let db: any
  try {
    db = new sqlite.DatabaseSync(path, { readOnly: true })
    const rows = db.prepare("SELECT value FROM credential WHERE integration_id = 'opencode' ORDER BY active DESC, time_updated DESC").all() as { value: string }[]
    for (const r of rows) { const l = parseGoLogin(r.value); if (l) out.push(l) }
  } catch { /* no credential table here */ } finally {
    try { db?.close() } catch { /* already closed */ }
  }
  return out
}

async function fromAuthJson(file: string): Promise<GoLogin[]> {
  try {
    const all = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    return ['opencode-go', 'opencode'].map((k) => parseGoLogin(all[k])).filter((l): l is GoLogin => !!l)
  } catch { return [] }
}

/** The person's OpenCode sign-in, or why there is none to use. Never throws, and an error never holds the token. */
export async function readOpenCodeLogin(roots: string[], now: number): Promise<LoginResult> {
  const found: GoLogin[] = []
  for (const db of await opencodeDbs(roots)) found.push(...(await fromDb(db)))
  for (const r of roots) found.push(...(await fromAuthJson(join(r.endsWith('.db') ? dirname(r) : r, 'auth.json'))))
  if (!found.length) return NONE
  const usable = found.find((l) => l.expiresAt === null || l.expiresAt > now)
  if (!usable) return { ok: false, error: "OpenCode's sign-in has expired. Use OpenCode once so it renews, then try again.", none: false }
  return { ok: true, login: usable }
}

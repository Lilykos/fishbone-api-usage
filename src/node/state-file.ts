// The agent state's own cache file, outside Orca's quota-limited plugin storage.
// Usage Insights keeps its scan cache the same way (its src/node/paths.mjs `cacheDir` and the
// tmp-file-plus-rename whole rewrites in its scan.mjs): a per-user cache directory, one JSON
// document, written beside itself under a temporary name and renamed over the old one so a
// killed write never leaves a half-written state behind. Only that storage mechanism is copied
// here; what the state means stays in src/core/agents.ts.
// @ts-ignore node typings are not shipped with Orca's types
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
// @ts-ignore node typings are not shipped with Orca's types
import { homedir, tmpdir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's types
import { join, posix, win32 } from 'node:path'
import { unpackState, type AgentState } from '../core/agents'

declare const process: { env: Record<string, string | undefined>; pid: number; platform: string }

/** The state file's name inside the state directory. */
export const STATE_FILE_NAME = 'agent-state.json'

const pathFor = (platform: string) => (platform === 'win32' ? win32 : posix)

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * The home directory env names, mirroring Usage Insights' `homeDir`: on Windows USERPROFILE
 * first, then HOME, then the `home` fallback (os.homedir(), which itself reads $HOME on POSIX
 * and USERPROFILE on Windows, so a call-time default honours a test's throwaway HOME).
 */
function homeDir(platform: string, env: Record<string, string | undefined>, home: string): string {
  return (platform === 'win32' ? nonEmpty(env.USERPROFILE) : undefined) ?? nonEmpty(env.HOME) ?? home
}

/**
 * Where the agent state file lives. `FISHBONE_STATE_DIR`, when set, is the state directory
 * itself (used verbatim, no subfolder appended) -- it exists for tests, which point it at a
 * throwaway folder so a suite can never write the real cache. Otherwise the platform cache
 * root, mirroring Usage Insights' `cacheDir`: %LOCALAPPDATA% on Windows, ~/Library/Caches on
 * macOS, and $XDG_CACHE_HOME or ~/.cache elsewhere (falling back to the OS temp dir when a
 * root cannot be named at all) -- each plus a `fishbone-api-usage` subfolder.
 * Resolved at call time from the passed-in (by default, the live) environment.
 */
export function resolveStateDir({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  tmpdir: fallbackTmp = tmpdir(),
}: {
  platform?: string
  env?: Record<string, string | undefined>
  home?: string
  tmpdir?: string
} = {}): string {
  const override = nonEmpty(env.FISHBONE_STATE_DIR)
  if (override) return override
  const p = pathFor(platform)
  const base = homeDir(platform, env, home)
  const fromHome = (...parts: string[]) => (base ? p.join(base, ...parts) : undefined)
  let root: string | undefined
  if (platform === 'win32') root = nonEmpty(env.LOCALAPPDATA)
  else if (platform === 'darwin') root = fromHome('Library', 'Caches')
  else root = nonEmpty(env.XDG_CACHE_HOME) ?? fromHome('.cache')
  return p.join(root ?? fallbackTmp, 'fishbone-api-usage')
}

/**
 * The state in `<dir>/agent-state.json`, or null when there is none to trust: a missing file,
 * an unreadable one, or content `unpackState` rejects (whole parse and truncated salvage
 * alike). A file cut short by a killed write salvages exactly as a truncated storage pack
 * did, because the same `unpackState` reads it. Never throws: the caller falls back to the
 * legacy storage parts when this yields nothing.
 */
export async function readStateFile(dir: string): Promise<AgentState | null> {
  let text: string
  try {
    text = await readFile(join(dir, STATE_FILE_NAME), 'utf8')
  } catch {
    return null
  }
  return unpackState([text])
}

/** Per-process counter making each write's temporary name its own, so overlapping writes never share one. */
let tmpCounter = 0

/**
 * Saves the whole state to `<dir>/agent-state.json` with no size quota: the state is written
 * to `agent-state.json.<pid>.<n>.tmp` in the same folder and renamed over the old file, so the
 * rename is atomic on the same filesystem and a reader only ever sees a whole state (or
 * salvages a torn one, above). The counter gives every write its own tmp file: two overlapping
 * writes in this process must never rename the same tmp (the second rename would find it gone).
 * Errors propagate to the caller: a failed file write is a disk
 * error, not the storage quota this replaces, so it must surface rather than silently fall
 * back to the quota-limited parts.
 */
export async function writeStateFile(dir: string, state: AgentState): Promise<void> {
  // `mode` applies only to directories this call creates; an existing user-selected parent is untouched.
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, STATE_FILE_NAME)
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, file)
  } catch (e) {
    await unlink(tmp).catch(() => undefined)
    throw e
  }
}

/**
 * Removes `<dir>/agent-state.json` if it is there. A missing file (or a state path that is
 * not a directory at all) is not an error; anything else propagates.
 */
export async function deleteStateFile(dir: string): Promise<void> {
  try {
    await unlink(join(dir, STATE_FILE_NAME))
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e
  }
}

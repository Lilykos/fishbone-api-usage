// Quota-heavy account history lives beside the agent cache, outside Orca's per-value storage cap.
// Each document is replaced atomically so an interrupted refresh leaves the last good reading.
// @ts-ignore node typings are not shipped with Orca's types
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
// @ts-ignore node typings are not shipped with Orca's types
import { join } from 'node:path'

declare const process: { pid: number }

export const OPENROUTER_STATE_FILE = 'openrouter-account.json'
export const DEEPSEEK_STATE_FILE = 'deepseek-snapshots.json'

let tmpCounter = 0

/** Reads a whole JSON document; only a missing file is treated as absent. */
export async function readAccountState<T>(dir: string, name: string): Promise<T | null> {
  try {
    const value: unknown = JSON.parse(await readFile(join(dir, name), 'utf8'))
    if (value === null) throw new Error('Invalid account state')
    return value as T
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw e
  }
}

/** Writes the complete replacement beside its target, then atomically renames it into place. */
export async function writeAccountState(dir: string, name: string, value: unknown): Promise<void> {
  // `mode` applies only to directories this call creates; an existing user-selected parent is untouched.
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, name)
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, file)
  } catch (e) {
    await unlink(tmp).catch(() => undefined)
    throw e
  }
}

export async function deleteAccountState(dir: string, name: string): Promise<void> {
  try {
    await unlink(join(dir, name))
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e
  }
}

/** UTF-8 bytes as serialized, matching the host store's size accounting. */
export function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

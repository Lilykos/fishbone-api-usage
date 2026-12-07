// @ts-ignore node typings are not shipped with Orca's types
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's types
import { tmpdir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's types
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { readOpenCodeLogin } from './opencode-login'

const NOW = Date.parse('2026-12-07T12:00:00Z')

async function withData(run: (dir: string, sqlite: any) => Promise<void>): Promise<void> {
  // @ts-ignore node:sqlite has no typings here
  const sqlite: any = await import('node:sqlite').catch(() => null)
  if (!sqlite) return
  const dir = mkdtempSync(join(tmpdir(), 'fishbone-oc-login-'))
  try { await run(dir, sqlite) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function credentials(sqlite: any, dir: string, rows: { value: unknown; active: number; integration?: string }[]): void {
  mkdirSync(dir, { recursive: true })
  const db = new sqlite.DatabaseSync(join(dir, 'opencode.db'))
  db.exec('CREATE TABLE credential (id text primary key, integration_id text, label text, value text, active integer, time_created integer, time_updated integer)')
  rows.forEach((r, i) => db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?)').run(`c${i}`, r.integration ?? 'opencode', 'Personal', JSON.stringify(r.value), r.active, i, i))
  db.close()
}

test('the sign-in is read from the credential table of the OpenCode database, the active one first', async () => {
  await withData(async (dir, sqlite) => {
    credentials(sqlite, dir, [
      { value: { type: 'oauth', access: 'OLD', expires: NOW + 1000 }, active: 0 },
      { value: { type: 'oauth', access: 'LIVE', expires: NOW + 3_600_000 }, active: 1 },
      { value: { type: 'oauth', access: 'OTHER', expires: NOW + 3_600_000 }, active: 1, integration: 'someone-else' },
    ])
    const r = await readOpenCodeLogin([dir], NOW)
    assert.equal(r.ok && r.login.token, 'LIVE')
  })
})

test('an expired sign-in is not used and not renewed, and the error never holds the token', async () => {
  await withData(async (dir, sqlite) => {
    credentials(sqlite, dir, [{ value: { type: 'oauth', access: 'STALE-TOKEN', expires: NOW - 1000 }, active: 1 }])
    const r = await readOpenCodeLogin([dir], NOW)
    assert.equal(r.ok, false)
    if (!r.ok) { assert.equal(r.none, false); assert.ok(r.error.includes('expired')); assert.ok(!r.error.includes('STALE')) }
  })
})

test('auth.json is the fallback, and with no sign-in at all the answer says there is none', async () => {
  await withData(async (dir) => {
    const empty = await readOpenCodeLogin([dir], NOW)
    assert.equal(empty.ok, false)
    if (!empty.ok) assert.equal(empty.none, true)
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'GO-KEY' } }))
    const r = await readOpenCodeLogin([dir], NOW)
    assert.equal(r.ok && r.login.token, 'GO-KEY')
  })
})

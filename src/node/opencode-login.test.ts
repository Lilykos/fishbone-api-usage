// @ts-ignore node typings are not shipped with Orca's types
import { writeFileSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's types
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { readOpenCodeLogin } from './opencode-login'
import { NOW_LIMITS as NOW, makeOpenCodeCredentialDb, withHome } from '../../tests/helpers'

test('the sign-in is read from the credential table of the OpenCode database, the active one first', async () => {
  await withHome(async (h) => {
    const db = await makeOpenCodeCredentialDb(h.paths.opencode, [
      { value: { type: 'oauth', access: 'OLD', expires: NOW + 1000 }, active: 0 },
      { value: { type: 'oauth', access: 'LIVE', expires: NOW + 3_600_000 }, active: 1 },
      { value: { type: 'oauth', access: 'OTHER', expires: NOW + 3_600_000 }, active: 1, integration: 'someone-else' },
    ])
    if (!db) return
    db.close()
    const r = await readOpenCodeLogin([h.paths.opencode], NOW)
    assert.equal(r.ok && r.login.token, 'LIVE')
  })
})

test('an expired sign-in is not used and not renewed, and the error never holds the token', async () => {
  await withHome(async (h) => {
    const db = await makeOpenCodeCredentialDb(h.paths.opencode, [{ value: { type: 'oauth', access: 'STALE-TOKEN', expires: NOW - 1000 }, active: 1 }])
    if (!db) return
    db.close()
    const r = await readOpenCodeLogin([h.paths.opencode], NOW)
    assert.equal(r.ok, false)
    if (!r.ok) { assert.equal(r.none, false); assert.ok(r.error.includes('expired')); assert.ok(!r.error.includes('STALE')) }
  })
})

test('auth.json is the fallback, and with no sign-in at all the answer says there is none', async () => {
  await withHome(async (h) => {
    // The same node:sqlite check the old withData() made, so a Node without it still skips this test.
    const db = await makeOpenCodeCredentialDb(h.paths.opencode, [])
    if (!db) return
    db.close()
    const empty = await readOpenCodeLogin([h.paths.opencode], NOW)
    assert.equal(empty.ok, false)
    if (!empty.ok) assert.equal(empty.none, true)
    writeFileSync(join(h.paths.opencode, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'GO-KEY' } }))
    const r = await readOpenCodeLogin([h.paths.opencode], NOW)
    assert.equal(r.ok && r.login.token, 'GO-KEY')
  })
})

import { assert, test } from 'orca/testing'
import { antigravityModels, antigravityStep, pbFields } from './antigravity'
import { pbEncode, type PbPair } from './antigravity-test-helpers'

// A model response step as Antigravity's CLI writes it: created time, usage (model number, input, output and the
// text/thinking split), a response id. Field numbers follow the CLI's own databases.
const at = Date.parse('2026-12-05T08:00:00Z') / 1000
const step = (over: { secs?: number; input?: number; output?: number; model?: number; response?: string | null; usage?: boolean } = {}): Uint8Array => {
  const usage: PbPair[] = [[1, over.model ?? 1527], [2, over.input ?? 10_585], [3, over.output ?? 104], [6, 24], [9, 80], [10, 24]]
  if (over.response !== null) usage.push([7, over.response ?? 'resp-1'])
  const pairs: PbPair[] = [[1, [[1, over.secs ?? at], [2, 911_542_000]]], [3, 2]]
  if (over.usage !== false) pairs.push([9, usage])
  if (over.response !== null) pairs.push([35, 'step-1'])
  return pbEncode(pairs)
}
const gen = pbEncode([[2, 'x'], [3, [[1, 1527], [6, 262_144], [28, 'gemini-4-hydrogen-low']]]])

test('a response step gives its time, model name, input and output tokens, keyed by its response id', () => {
  const models = antigravityModels(gen)
  assert.equal(models.get(1527), 'gemini-4-hydrogen-low')
  const ev = antigravityStep(step(), models, 'conv-1', 4)!
  assert.equal(ev.date, '2026-12-05')
  assert.equal(ev.t, at * 1000 + 911)
  assert.equal(ev.model, 'gemini-4-hydrogen-low')
  assert.deepEqual(ev.tokens, { input: 10_585, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 104 })
  // The same response read from a copied conversation has the same key, so it counts once.
  assert.equal(antigravityStep(step(), models, 'conv-copy', 9)!.key, ev.key)
  assert.notEqual(antigravityStep(step({ response: 'resp-2' }), models, 'conv-1', 4)!.key, ev.key)
})

test('without a response or step id the conversation and step number are the key', () => {
  const a = antigravityStep(step({ response: null }), new Map(), 'conv-1', 4)!
  assert.notEqual(a.key, antigravityStep(step({ response: null }), new Map(), 'conv-1', 5)!.key)
  // An unknown model number still counts, under a name that says so.
  assert.equal(antigravityStep(step({ model: 99 }), new Map(), 'c', 1)!.model, 'antigravity-model-99')
})

test('steps that are not responses with token counts, and malformed bytes, give nothing', () => {
  assert.equal(antigravityStep(step({ usage: false }), new Map(), 'c', 0), null)
  assert.equal(antigravityStep(step({ input: 0, output: 0 }), new Map(), 'c', 0), null)
  assert.equal(antigravityStep(step({ secs: 0 }), new Map(), 'c', 0), null)
  assert.equal(antigravityStep(null, new Map(), 'c', 0), null)
  assert.equal(antigravityStep(Uint8Array.from([0x4a, 0x50, 0x01]), new Map(), 'c', 0), null) // a length past the end
  assert.equal(pbFields(Uint8Array.from([0x00])), null) // field 0 is not valid
  assert.equal(antigravityModels(Uint8Array.from([0xff])).size, 0)
})

test('a model name must look like one: long or free text is never taken as a model', () => {
  const prose = pbEncode([[3, [[1, 7], [28, 'please summarise my private notes about the plan']]]])
  assert.equal(antigravityModels(prose).size, 0)
})

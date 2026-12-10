// Antigravity's CLI keeps each conversation in its own SQLite database (~/.gemini/antigravity-cli/conversations),
// one row per step, with the step's metadata as a protobuf message. A model response step carries its time, the
// model and its token counts there. Only those numbers and the model name are read: the step payload, which holds
// the conversation itself, is never touched.
//
// The format is Antigravity's own and undocumented, so this reads it defensively: any field that is missing or not
// of the expected wire type makes the step count as having no usage, never as a wrong number.
//
// Field numbers, as found in the CLI's databases:
//   step metadata  .1 = created {1: seconds, 2: nanos}   .9 = usage   .35 = step id
//   usage          .1 = model (enum)   .2 = input tokens   .3 = output tokens (.9 + .10: text and thinking)
//                  .7 = response id
//   gen_metadata   .3.1 = model (enum)   .3.28 = that model's name
import { hash32, type Tokens, type UsageEvent } from './agents'
import { utcDay } from './dates'

type Field = { wire: number; num?: number; bytes?: Uint8Array }

/** The top-level fields of one protobuf message, by number; null when the bytes are not a well-formed message. */
export function pbFields(b: Uint8Array): Map<number, Field[]> | null {
  const out = new Map<number, Field[]>()
  let i = 0
  const varint = (): number | null => {
    let r = 0
    let mul = 1
    for (let n = 0; n < 10; n++) {
      if (i >= b.length) return null
      const c = b[i++]
      r += (c & 0x7f) * mul
      if (c < 0x80) return r
      mul *= 128
    }
    return null
  }
  while (i < b.length) {
    const key = varint()
    if (key === null) return null
    const field = Math.floor(key / 8)
    const wire = key % 8
    if (field === 0) return null
    let f: Field
    if (wire === 0) {
      const v = varint()
      if (v === null) return null
      f = { wire, num: v }
    } else if (wire === 2) {
      const n = varint()
      if (n === null || i + n > b.length) return null
      f = { wire, bytes: b.subarray(i, i + n) }
      i += n
    } else if (wire === 1) {
      if (i + 8 > b.length) return null
      i += 8
      f = { wire }
    } else if (wire === 5) {
      if (i + 4 > b.length) return null
      i += 4
      f = { wire }
    } else return null
    const list = out.get(field)
    if (list) list.push(f)
    else out.set(field, [f])
  }
  return out
}

const num = (m: Map<number, Field[]> | null, f: number): number | null => {
  const x = m?.get(f)?.[0]
  return x && x.wire === 0 && x.num !== undefined && Number.isFinite(x.num) ? x.num : null
}
const sub = (m: Map<number, Field[]> | null, f: number): Map<number, Field[]> | null => {
  const x = m?.get(f)?.[0]
  return x && x.wire === 2 && x.bytes ? pbFields(x.bytes) : null
}
const text = (m: Map<number, Field[]> | null, f: number): string | null => {
  const x = m?.get(f)?.[0]
  if (!x || x.wire !== 2 || !x.bytes || x.bytes.length > 200) return null
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(x.bytes)
    return s.length ? s : null
  } catch {
    return null
  }
}

/** The model names a conversation's generation metadata gives for its model numbers. */
export function antigravityModels(gen: Uint8Array | null | undefined): Map<number, string> {
  const out = new Map<number, string>()
  if (!gen) return out
  const cfg = sub(pbFields(gen), 3)
  const id = num(cfg, 1)
  const name = text(cfg, 28)
  // A model name, not free text: letters, digits and a few separators.
  if (id !== null && name && /^[A-Za-z0-9._:/-]{1,80}$/.test(name)) out.set(id, name)
  return out
}

/**
 * One step's metadata as a usage event, or null when the step is not a model response with token counts.
 * `conversation` and `idx` identify the step when it carries no response id.
 */
export function antigravityStep(meta: Uint8Array | null | undefined, models: Map<number, string>, conversation: string, idx: number): UsageEvent | null {
  if (!meta) return null
  const m = pbFields(meta)
  const usage = sub(m, 9)
  if (!usage) return null
  const input = num(usage, 2) ?? 0
  const output = num(usage, 3) ?? 0
  if (input + output === 0) return null
  const created = sub(m, 1)
  const secs = num(created, 1)
  if (secs === null || secs <= 0) return null
  const t = secs * 1000 + Math.floor((num(created, 2) ?? 0) / 1e6)
  const date = new Date(t)
  if (!Number.isFinite(date.getTime())) return null
  const modelId = num(usage, 1)
  const model = (modelId !== null && models.get(modelId)) || (modelId !== null ? `antigravity-model-${modelId}` : 'unknown')
  const tokens: Tokens = { input, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output }
  const response = text(usage, 7) ?? text(m, 35)
  return { t, date: utcDay(t), model, tokens, key: hash32('antigravity:' + (response ?? `${conversation}:${idx}`)) }
}

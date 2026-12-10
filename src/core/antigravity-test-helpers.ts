// Builds protobuf bytes for the tests that exercise the Antigravity reader: [field, value] pairs, where a
// value is a number (varint), a string or nested pairs. Not part of the production module.
export type PbValue = number | string | PbPair[]
export type PbPair = [number, PbValue]

export function pbEncode(pairs: PbPair[]): Uint8Array {
  const out: number[] = []
  const varint = (v: number): void => { let x = v; while (x >= 128) { out.push((x % 128) | 0x80); x = Math.floor(x / 128) } out.push(x) }
  for (const [f, v] of pairs) {
    if (typeof v === 'number') { varint(f * 8); varint(v); continue }
    const bytes = typeof v === 'string' ? new TextEncoder().encode(v) : pbEncode(v)
    varint(f * 8 + 2); varint(bytes.length); for (const x of bytes) out.push(x)
  }
  return Uint8Array.from(out)
}

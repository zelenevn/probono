/**
 * Does the owner's key control an agent account? Ported from `checkAgentKey` in
 * agents/tools/src/owner.ts ("Owner commands"): the agent account's key must be exactly
 * "1 of 2" over the owner's key and one other simple key. The Mirror Node shows such a key as
 * `ProtobufEncoded`; this file decodes the few protobuf fields of Hedera's `Key` it needs, so the
 * page does not load the SDK to read it.
 */

export type KeyMember = { type: 'ED25519' | 'ECDSA_SECP256K1'; hex: string }

export type OwnerKeyCheck =
  | { ok: true; owner: KeyMember; other: KeyMember }
  | { ok: false; detail: string }

type MirrorKeyLike = { _type: string; key: string } | null | undefined

/** Hedera `Key`, only the fields an agent account's key uses. */
type DecodedKey =
  | { kind: 'ed25519'; bytes: Uint8Array }
  | { kind: 'ecdsa'; bytes: Uint8Array }
  | { kind: 'threshold'; threshold: number; keys: DecodedKey[] }
  | { kind: 'list'; keys: DecodedKey[] }
  | { kind: 'other' }

// Field numbers from Hedera's basic_types.proto.
const KEY_ED25519 = 2
const KEY_THRESHOLD = 5
const KEY_LIST = 6
const KEY_ECDSA = 7
const THRESHOLD_VALUE = 1
const THRESHOLD_KEYS = 2
const LIST_KEYS = 1

class Reader {
  pos = 0
  constructor(readonly bytes: Uint8Array) {}
  get done() {
    return this.pos >= this.bytes.length
  }
  varint(): number {
    let result = 0
    let shift = 0
    for (;;) {
      if (this.pos >= this.bytes.length) throw new Error('truncated varint')
      const b = this.bytes[this.pos++] as number
      result += (b & 0x7f) * 2 ** shift
      if ((b & 0x80) === 0) return result
      shift += 7
      if (shift > 49) throw new Error('varint too long')
    }
  }
  chunk(): Uint8Array {
    const len = this.varint()
    if (this.pos + len > this.bytes.length) throw new Error('truncated field')
    const out = this.bytes.subarray(this.pos, this.pos + len)
    this.pos += len
    return out
  }
  skip(wire: number) {
    if (wire === 0) this.varint()
    else if (wire === 2) this.chunk()
    else if (wire === 1) this.pos += 8
    else if (wire === 5) this.pos += 4
    else throw new Error(`unknown wire type ${wire}`)
    if (this.pos > this.bytes.length) throw new Error('truncated field')
  }
}

/** Each (field, wire type, value) of one message. */
function* fields(bytes: Uint8Array) {
  const r = new Reader(bytes)
  while (!r.done) {
    const tag = r.varint()
    const field = Math.floor(tag / 8)
    const wire = tag & 7
    if (wire === 2) yield { field, wire, value: r.chunk() }
    else if (wire === 0) yield { field, wire, value: r.varint() }
    else {
      r.skip(wire)
      yield { field, wire, value: null }
    }
  }
}

function decodeList(bytes: Uint8Array): DecodedKey[] {
  const keys: DecodedKey[] = []
  for (const f of fields(bytes))
    if (f.field === LIST_KEYS && f.value instanceof Uint8Array) keys.push(decodeKey(f.value))
  return keys
}

export function decodeKey(bytes: Uint8Array): DecodedKey {
  let key: DecodedKey = { kind: 'other' }
  for (const f of fields(bytes)) {
    if (!(f.value instanceof Uint8Array)) continue
    if (f.field === KEY_ED25519) key = { kind: 'ed25519', bytes: f.value }
    else if (f.field === KEY_ECDSA) key = { kind: 'ecdsa', bytes: f.value }
    else if (f.field === KEY_LIST) key = { kind: 'list', keys: decodeList(f.value) }
    else if (f.field === KEY_THRESHOLD) {
      let threshold = 0
      let keys: DecodedKey[] = []
      for (const t of fields(f.value)) {
        if (t.field === THRESHOLD_VALUE && typeof t.value === 'number') threshold = t.value
        if (t.field === THRESHOLD_KEYS && t.value instanceof Uint8Array) keys = decodeList(t.value)
      }
      key = { kind: 'threshold', threshold, keys }
    }
  }
  return key
}

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

function fromHex(hex: string): Uint8Array | null {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) return null
  return Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16))
}

function memberOf(key: DecodedKey): KeyMember | null {
  if (key.kind === 'ed25519' && key.bytes.length === 32)
    return { type: 'ED25519', hex: toHex(key.bytes) }
  if (key.kind === 'ecdsa' && key.bytes.length === 33)
    return { type: 'ECDSA_SECP256K1', hex: toHex(key.bytes) }
  return null
}

/** A Mirror Node key that is one ED25519 or ECDSA key, else null. */
export function simpleMirrorKey(mirrorKey: MirrorKeyLike): KeyMember | null {
  if (!mirrorKey) return null
  const hex = mirrorKey.key.toLowerCase()
  if (mirrorKey._type === 'ED25519' && /^[0-9a-f]{64}$/.test(hex)) return { type: 'ED25519', hex }
  if (mirrorKey._type === 'ECDSA_SECP256K1' && /^[0-9a-f]{66}$/.test(hex))
    return { type: 'ECDSA_SECP256K1', hex }
  return null
}

export function checkOwnerKey(mirrorKey: MirrorKeyLike, ownerHex: string): OwnerKeyCheck {
  const owner = ownerHex.toLowerCase()
  const simple = simpleMirrorKey(mirrorKey)
  if (simple) {
    return {
      ok: false,
      detail:
        simple.hex === owner
          ? "The account's key is your key alone: the agent's key has already been taken off."
          : "The account's key is a single key that is not yours.",
    }
  }
  if (mirrorKey?._type !== 'ProtobufEncoded')
    return { ok: false, detail: "The account's key is not a threshold key." }
  const bytes = fromHex(mirrorKey.key)
  let decoded: DecodedKey | null = null
  try {
    decoded = bytes ? decodeKey(bytes) : null
  } catch {
    decoded = null
  }
  if (!decoded) return { ok: false, detail: "The account's key could not be read." }
  if (decoded.kind !== 'threshold')
    return { ok: false, detail: "The account's key is not a threshold key." }
  if (decoded.threshold !== 1 || decoded.keys.length !== 2)
    return {
      ok: false,
      detail: `The account's key needs ${decoded.threshold} of ${decoded.keys.length} keys, not 1 of 2.`,
    }
  const [first, second] = decoded.keys.map(memberOf)
  if (!first || !second)
    return { ok: false, detail: "A member of the account's key is not a simple key." }
  const owned = [first, second].filter((m) => m.hex === owner).length
  if (owned !== 1)
    return {
      ok: false,
      detail: owned === 0 ? 'Your key is not one of the two keys.' : 'Both keys are your key.',
    }
  return first.hex === owner
    ? { ok: true, owner: first, other: second }
    : { ok: true, owner: second, other: first }
}

// ---------------------------------------------------------------------------------------------
// Encoding, for samples and tests: a 1-of-2 threshold key over two ED25519 keys.

const varint = (n: number): number[] => {
  const out: number[] = []
  let v = n
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  out.push(v)
  return out
}
const field = (n: number, body: number[]) => [n * 8 + 2, ...varint(body.length), ...body]

export function encodeOneOfTwo(ed25519A: string, ed25519B: string): string {
  const key = (hex: string) => field(KEY_ED25519, Array.from(fromHex(hex) ?? []))
  const list = [...field(LIST_KEYS, key(ed25519A)), ...field(LIST_KEYS, key(ed25519B))]
  const threshold = [THRESHOLD_VALUE * 8, 1, ...field(THRESHOLD_KEYS, list)]
  return toHex(Uint8Array.from(field(KEY_THRESHOLD, threshold)))
}

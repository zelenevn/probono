export type SimpleKeyType = 'ED25519' | 'ECDSA_SECP256K1'

export type GrantKeyMember = { type: SimpleKeyType; hex: string }

export type GrantKeyRefusal =
  | 'malformed_key'
  | 'wrong_structure'
  | 'duplicate_keys'
  | 'policy_key_mismatch'

export type GrantKeyCheck =
  | { ok: true; keys: { policy: GrantKeyMember; lab: GrantKeyMember; refund: GrantKeyMember } }
  | { ok: false; reason: GrantKeyRefusal; detail: string }

type DecodedKey =
  | { kind: 'simple'; member: GrantKeyMember }
  | { kind: 'list'; threshold: number | null; keys: DecodedKey[] }
  | { kind: 'unsupported'; field: number }

type Field = { number: number; varint?: bigint; bytes?: Uint8Array }

const WIRE_VARINT = 0
const WIRE_LENGTH_DELIMITED = 2
const MAX_VARINT_BYTES = 10
const MAX_DEPTH = 8

const KEY_ED25519 = 2
const KEY_THRESHOLD = 5
const KEY_LIST = 6
const KEY_ECDSA_SECP256K1 = 7
const KEY_LIST_KEYS = 1
const THRESHOLD_VALUE = 1
const THRESHOLD_KEYS = 2

const simpleKeyLengths: Record<SimpleKeyType, number> = { ED25519: 32, ECDSA_SECP256K1: 33 }

class MalformedKeyError extends Error {
  override name = 'MalformedKeyError'
}

function malformed(detail: string): never {
  throw new MalformedKeyError(detail)
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) malformed('key is not a non-empty even-length hex string')
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function readVarint(bytes: Uint8Array, start: number): { value: bigint; next: number } {
  let value = 0n
  for (let index = 0; index < MAX_VARINT_BYTES; index += 1) {
    const byte = bytes[start + index]
    if (byte === undefined) malformed('varint runs past the end of the key')
    value |= BigInt(byte & 0x7f) << BigInt(7 * index)
    if ((byte & 0x80) === 0) return { value, next: start + index + 1 }
  }
  return malformed('varint is longer than 10 bytes')
}

function readFields(bytes: Uint8Array): Field[] {
  const fields: Field[] = []
  let offset = 0
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset)
    offset = tag.next
    const number = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 7n)
    if (number < 1) malformed('field number 0')
    if (wireType === WIRE_VARINT) {
      const value = readVarint(bytes, offset)
      fields.push({ number, varint: value.value })
      offset = value.next
    } else if (wireType === WIRE_LENGTH_DELIMITED) {
      const length = readVarint(bytes, offset)
      const end = length.next + Number(length.value)
      if (length.value > BigInt(bytes.length) || end > bytes.length) {
        malformed('length-delimited field runs past the end of the key')
      }
      fields.push({ number, bytes: bytes.subarray(length.next, end) })
      offset = end
    } else {
      malformed(`unsupported wire type ${wireType}`)
    }
  }
  return fields
}

function lengthDelimited(field: Field): Uint8Array {
  return field.bytes ?? malformed(`field ${field.number} is not length-delimited`)
}

function decodeKeyList(bytes: Uint8Array, depth: number): DecodedKey[] {
  return readFields(bytes).map((field) => {
    if (field.number !== KEY_LIST_KEYS) malformed(`unknown field ${field.number} in a key list`)
    return decodeKey(lengthDelimited(field), depth + 1)
  })
}

function decodeThresholdKey(bytes: Uint8Array, depth: number): DecodedKey {
  const fields = readFields(bytes)
  const thresholds = fields.filter((field) => field.number === THRESHOLD_VALUE)
  const lists = fields.filter((field) => field.number === THRESHOLD_KEYS)
  if (
    thresholds.length > 1 ||
    lists.length > 1 ||
    thresholds.length + lists.length !== fields.length
  ) {
    malformed('threshold key has repeated or unknown fields')
  }
  const thresholdField = thresholds[0]
  if (thresholdField && thresholdField.varint === undefined) malformed('threshold is not a varint')
  const listField = lists[0]
  return {
    kind: 'list',
    threshold: Number(thresholdField?.varint ?? 0n),
    keys: listField ? decodeKeyList(lengthDelimited(listField), depth) : [],
  }
}

function decodeSimpleKey(type: SimpleKeyType, field: Field): DecodedKey {
  const bytes = lengthDelimited(field)
  if (bytes.length !== simpleKeyLengths[type]) {
    malformed(`${type} key has ${bytes.length} bytes, expected ${simpleKeyLengths[type]}`)
  }
  return { kind: 'simple', member: { type, hex: bytesToHex(bytes) } }
}

function decodeKey(bytes: Uint8Array, depth = 0): DecodedKey {
  if (depth > MAX_DEPTH) malformed('key is nested too deeply')
  const fields = readFields(bytes)
  const [field] = fields
  if (fields.length !== 1 || !field)
    malformed(`a key must set exactly one field, found ${fields.length}`)
  switch (field.number) {
    case KEY_ED25519:
      return decodeSimpleKey('ED25519', field)
    case KEY_ECDSA_SECP256K1:
      return decodeSimpleKey('ECDSA_SECP256K1', field)
    case KEY_LIST:
      return { kind: 'list', threshold: null, keys: decodeKeyList(lengthDelimited(field), depth) }
    case KEY_THRESHOLD:
      return decodeThresholdKey(lengthDelimited(field), depth)
    default:
      return { kind: 'unsupported', field: field.number }
  }
}

function decodeMirrorKey(mirrorKey: unknown): DecodedKey {
  if (typeof mirrorKey !== 'object' || mirrorKey === null) malformed('key is not an object')
  const { _type, key } = mirrorKey as { _type?: unknown; key?: unknown }
  if (_type !== 'ProtobufEncoded') malformed(`key type is ${String(_type)}, not ProtobufEncoded`)
  if (typeof key !== 'string') malformed('key has no hex string')
  return decodeKey(hexToBytes(key))
}

function simpleMember(key: DecodedKey | undefined): GrantKeyMember | null {
  return key?.kind === 'simple' ? key.member : null
}

function grantMembers(key: DecodedKey) {
  if (key.kind !== 'list' || key.threshold !== null || key.keys.length !== 2) return null
  const [policyEntry, pair] = key.keys
  if (pair?.kind !== 'list' || pair.threshold !== 1 || pair.keys.length !== 2) return null
  const policy = simpleMember(policyEntry)
  const lab = simpleMember(pair.keys[0])
  const refund = simpleMember(pair.keys[1])
  return policy && lab && refund ? { policy, lab, refund } : null
}

function normalisePublicKeyHex(text: string): string | null {
  const hex = text.trim().replace(/^0x/i, '').toLowerCase()
  return /^[0-9a-f]{64}$|^[0-9a-f]{66}$/.test(hex) ? hex : null
}

export function checkGrantKey(mirrorKey: unknown, policyPublicKeyHex: string): GrantKeyCheck {
  let decoded: DecodedKey
  try {
    decoded = decodeMirrorKey(mirrorKey)
  } catch (error) {
    if (error instanceof MalformedKeyError) {
      return { ok: false, reason: 'malformed_key', detail: error.message }
    }
    throw error
  }
  const members = grantMembers(decoded)
  if (!members) {
    return {
      ok: false,
      reason: 'wrong_structure',
      detail: 'expected a key list of [policy, threshold 1 of (lab, refund)]',
    }
  }
  const distinct = new Set([members.policy.hex, members.lab.hex, members.refund.hex])
  if (distinct.size !== 3) {
    return {
      ok: false,
      reason: 'duplicate_keys',
      detail: 'policy, lab and refund keys must differ',
    }
  }
  const expectedPolicy = normalisePublicKeyHex(policyPublicKeyHex)
  if (expectedPolicy !== members.policy.hex) {
    return {
      ok: false,
      reason: 'policy_key_mismatch',
      detail: `the key requires policy key ${members.policy.hex}, not ${policyPublicKeyHex}`,
    }
  }
  return { ok: true, keys: members }
}

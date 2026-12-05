const byteHex = /^(?:[0-9a-fA-F]{2})+$/
const LONGEST_RAW_KEY_BYTES = 33

export function withoutHexPrefix(text: string): string {
  return text.trim().replace(/^0x/i, '')
}

export function isDerHex(text: string): boolean {
  if (!byteHex.test(text) || !text.startsWith('30')) return false
  const bytes = text.length / 2
  if (bytes <= LONGEST_RAW_KEY_BYTES) return false
  const first = Number.parseInt(text.slice(2, 4), 16)
  if (first < 0x80) return bytes === 2 + first
  const lengthBytes = first - 0x80
  if (lengthBytes < 1 || lengthBytes > 2) return false
  const length = Number.parseInt(text.slice(4, 4 + lengthBytes * 2), 16)
  return bytes === 2 + lengthBytes + length
}

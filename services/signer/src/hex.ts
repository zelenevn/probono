const derHex = /^30[0-9a-fA-F]+$/

export function withoutHexPrefix(text: string): string {
  return text.trim().replace(/^0x/i, '')
}

export function isDerHex(text: string): boolean {
  return derHex.test(text)
}

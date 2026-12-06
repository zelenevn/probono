/**
 * Hedera transaction IDs come in two spellings:
 *   SDK / wallets:  0.0.1234@1700000000.000000001
 *   Mirror Node:    0.0.1234-1700000000-000000001
 * The indexer uses the Mirror Node form; people read the SDK form.
 */
const SDK_FORM = /^(\d+\.\d+\.\d+)@(\d+)\.(\d{1,9})$/
const MIRROR_FORM = /^(\d+\.\d+\.\d+)-(\d+)-(\d{1,9})$/

export function toMirrorTxId(id: string): string {
  if (MIRROR_FORM.test(id)) return id
  const m = SDK_FORM.exec(id)
  if (!m) throw new Error(`Invalid Hedera transaction ID: ${id}`)
  return `${m[1]}-${m[2]}-${(m[3] ?? '').padStart(9, '0')}`
}

export function toDisplayTxId(id: string): string {
  if (SDK_FORM.test(id)) return id
  const m = MIRROR_FORM.exec(id)
  if (!m) throw new Error(`Invalid Hedera transaction ID: ${id}`)
  return `${m[1]}@${m[2]}.${(m[3] ?? '').padStart(9, '0')}`
}

export const isHederaTxId = (id: string): boolean => SDK_FORM.test(id) || MIRROR_FORM.test(id)

/** "0.0.7162784@…1393.46": the payer account and the tail of the valid-start time, for tables.
 * Show it with the full ID in a tooltip and copy button (HashId's `display`). */
export function shortTxId(id: string): string {
  const [account = '', start = ''] = toDisplayTxId(id).split('@')
  const [sec = '', nanos = ''] = start.split('.')
  return `${account}@…${sec.slice(-4)}.${nanos.slice(0, 2)}`
}

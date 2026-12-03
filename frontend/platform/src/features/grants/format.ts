import type { Amount } from '../../shared/amount'

/** Board style for money; shared with every feature. */
/** "425.20 USDC". */
export { formatAmount as moneyWithSymbol, formatMoney as money } from '../../shared/amount'

/** Share of `part` in `whole` as a whole percentage, clamped to 0–100. */
export function percent(part: bigint, whole: bigint): number {
  if (whole <= 0n) return 0
  const p = Number((part * 100n) / whole)
  return Math.min(100, Math.max(0, p))
}

export const sum = (amounts: Amount[], like: Amount): Amount => ({
  ...like,
  value: amounts.reduce((acc, a) => acc + a.value, 0n),
})

const count = new Intl.NumberFormat('en-GB')
export const formatCount = (n: number) => count.format(n)

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const time = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'UTC',
})

/** "5 Dec". */
export const formatDay = (iso: string) => day.format(new Date(iso))
/** "18:02 UTC". */
export const formatTime = (iso: string | number) => `${time.format(new Date(iso))} UTC`
/** "5 Dec, 18:02 UTC". */
export const formatDayTime = (iso: string) => `${formatDay(iso)}, ${formatTime(iso)}`

/** "PDF, 2.4 MB". */
export function formatFile(mediaType: string, sizeBytes: number): string {
  const kind = mediaType.split('/').pop()?.toUpperCase() ?? 'File'
  const mb = sizeBytes / 1_000_000
  const size = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(sizeBytes / 1000))} kB`
  return `${kind}, ${size}`
}

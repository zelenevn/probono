import { type Amount, formatMoney } from '../../shared/amount'

/**
 * Share of `part` in `whole` for a progress bar, in tenths of a percent and clamped to 0–100.
 * Bigint division, so large amounts never pass through floating point before the result.
 */
export function percent(part: bigint, whole: bigint): number {
  if (whole <= 0n || part <= 0n) return 0
  if (part >= whole) return 100
  return Number((part * 1000n) / whole) / 10
}

export const sum = (amounts: Amount[], like: Amount): Amount => ({
  ...like,
  value: amounts.reduce((acc, a) => acc + a.value, 0n),
})

/** Unit prices are fractions of a cent, so show at least three decimals: 0.035, 0.070. */
export function formatUnitPrice(a: Amount): string {
  const [int, frac = ''] = formatMoney(a).split('.')
  return `${int}.${frac.padEnd(3, '0')}`
}

const count = new Intl.NumberFormat('en-GB')
export const formatCount = (n: number) => count.format(n)

/** "PDF, 2.4 MB". */
export function formatFile(mediaType: string, sizeBytes: number): string {
  const kind = mediaType.split('/').pop()?.toUpperCase() ?? 'File'
  const mb = sizeBytes / 1_000_000
  const size = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(sizeBytes / 1000))} kB`
  return `${kind}, ${size}`
}

/** "PDF, 2.4 MB" when the file is known, else "report file" for a live report link. */
export const formatFileOr = (mediaType: string | null, sizeBytes: number | null) =>
  mediaType !== null && sizeBytes !== null ? formatFile(mediaType, sizeBytes) : 'report file'

/**
 * A link target from a public message, or null. Anyone can post on HCS, so only http(s) URLs and
 * platform paths become links; anything else (javascript:, data:) is shown as text.
 */
export const safeHref = (uri: string): string | null =>
  /^https?:\/\/[^\s]+$/i.test(uri) || /^\/(?!\/)\S*$/.test(uri) ? uri : null

/**
 * An open grant whose funding window has passed: it takes no more money and waits to become
 * active (budget reached) or to expire. The grant page, its card and the funding strip all
 * read this one rule.
 */
export const fundingPassed = (g: { status: string; fundingDeadline: string }, now = Date.now()) =>
  g.status === 'open' && Date.parse(g.fundingDeadline) <= now

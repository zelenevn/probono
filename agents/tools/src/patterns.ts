export const transactionIdPattern = /^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$/
export const amountPattern = /^(0|[1-9][0-9]{0,18})$/
export const wholeNumberPattern = /^(0|[1-9][0-9]*)$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value)
}

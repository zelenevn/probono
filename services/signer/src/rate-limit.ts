export type Admit = (key: string, now: number) => boolean

export function slidingWindowLimit(limit: number, windowSeconds: number): Admit {
  const admitted = new Map<string, number[]>()
  return (key, now) => {
    const recent = (admitted.get(key) ?? []).filter((at) => now - at < windowSeconds)
    if (recent.length >= limit) {
      admitted.set(key, recent)
      return false
    }
    admitted.set(key, [...recent, now])
    return true
  }
}

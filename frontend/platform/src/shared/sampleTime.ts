// Sample data is dated around 5 Dec 2025. In the browser with sample data on, every sample
// date moves forward by whole years to the current year, so open sample grants stay open and
// "5 Dec" still reads "5 Dec". Unit tests (MODE 'test') and a pinned 2025 clock see the
// dates as written.

const SAMPLE_YEAR = 2025

function shiftYears(): number {
  if (import.meta.env.MODE === 'test' || typeof window === 'undefined') return 0
  return Math.max(0, new Date().getUTCFullYear() - SAMPLE_YEAR)
}

/** A sample ISO 8601 timestamp, moved to the current year in the browser. */
export function sampleAt(iso: string): string {
  const years = shiftYears()
  if (years === 0) return iso
  const d = new Date(iso)
  d.setUTCFullYear(d.getUTCFullYear() + years)
  return d.toISOString().replace('.000Z', 'Z')
}

import { describe, expect, it } from 'vitest'
import { formatDay, formatDayTime, formatTime } from './time'

describe('UTC time formatters', () => {
  const at = '2026-12-05T18:02:09Z'
  it('formats the day', () => expect(formatDay(at)).toBe('5 Dec'))
  it('formats the time with and without seconds', () => {
    expect(formatTime(at)).toBe('18:02 UTC')
    expect(formatTime(at, true)).toBe('18:02:09 UTC')
    expect(formatTime(Date.parse('2026-12-05T00:05:00Z'))).toBe('00:05 UTC')
  })
  it('formats day and time', () => {
    expect(formatDayTime(at)).toBe('5 Dec, 18:02 UTC')
    expect(formatDayTime(at, true)).toBe('5 Dec, 18:02:09 UTC')
  })
})

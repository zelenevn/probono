import { defsSchema } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { grantIdPattern, newGrantId } from './grant-id.ts'

describe('newGrantId', () => {
  it('matches the shared ID pattern', () => {
    const shared = new RegExp(defsSchema.$defs.id.pattern)
    for (let index = 0; index < 50; index += 1) {
      expect(newGrantId()).toMatch(shared)
    }
  })

  it('does not repeat', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newGrantId()))
    expect(ids.size).toBe(1000)
  })

  it('exposes the shared pattern', () => {
    expect(grantIdPattern.source).toBe(defsSchema.$defs.id.pattern)
  })
})

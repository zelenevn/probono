import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { packageRoot } from '../test/support/fixtures.ts'
import { canonicalBytes } from './canonical.ts'
import type { Message } from './generated.ts'
import { decodeMessage, encodeMessage, MAX_MESSAGE_BYTES, validateMessage } from './validate.ts'

const vector = JSON.parse(
  readFileSync(join(packageRoot, 'vectors', 'size-limit.json'), 'utf8'),
) as { limit: number; accepted: Message; refused: Message }

describe('size limit', () => {
  it('is 1024 bytes', () => {
    expect(MAX_MESSAGE_BYTES).toBe(vector.limit)
  })

  it('accepts a message of exactly 1024 canonical bytes', () => {
    const bytes = encodeMessage(vector.accepted)
    expect(bytes.length).toBe(1024)
    expect(decodeMessage(bytes)).toMatchObject({ ok: true })
  })

  it('refuses a message of 1025 canonical bytes when writing and when reading', () => {
    const bytes = canonicalBytes(vector.refused)
    expect(bytes.length).toBe(1025)
    expect(validateMessage(vector.refused)).toMatchObject({ ok: false, reason: 'too_large' })
    expect(() => encodeMessage(vector.refused)).toThrow(/too_large/)
    expect(decodeMessage(bytes)).toMatchObject({ ok: false, reason: 'too_large' })
  })
})

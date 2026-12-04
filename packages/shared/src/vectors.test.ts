import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { packageRoot } from '../test/support/fixtures.ts'
import { CanonicalError, canonicalize } from './canonical.ts'
import { sha256Hex } from './hash.ts'
import { InvalidRequestError, reqHash, resHash } from './inference.ts'
import { decodeMessage } from './validate.ts'

type Vectors = {
  canonical: { name: string; input: unknown; canonical: string; sha256: string }[]
  rejected: { name: string; input: unknown }[]
  numberForms: { json: string; canonical: string }[]
  requests: { name: string; input: unknown; canonical: string; reqHash: string }[]
  invalidRequests: { name: string; input: unknown }[]
  responses: { name: string; output: string; resHash: string }[]
}

const readVectors = <T>(file: string): T =>
  JSON.parse(readFileSync(join(packageRoot, 'vectors', file), 'utf8')) as T

const vectors = readVectors<Vectors>('canonical.json')
const wire = readVectors<{ name: string; base64: string; expect: string }[]>('wire.json')
const named = <T extends { name: string }>(items: T[]) =>
  items.map((item) => [item.name, item] as const)

describe('canonical vectors', () => {
  it('has at least ten', () => {
    expect(vectors.canonical.length).toBeGreaterThanOrEqual(10)
  })

  it.each(named(vectors.canonical))('%s', (_name, vector) => {
    const canonical = canonicalize(vector.input)
    expect(canonical).toBe(vector.canonical)
    expect(sha256Hex(canonical)).toBe(vector.sha256)
  })

  it.each(named(vectors.rejected))('rejects %s', (_name, vector) => {
    expect(() => canonicalize(vector.input)).toThrow(CanonicalError)
  })

  it.each(vectors.numberForms.map((v) => [v.json, v] as const))('reads %s', (_json, vector) => {
    expect(canonicalize(JSON.parse(vector.json))).toBe(vector.canonical)
  })
})

describe('request and response hashes', () => {
  it.each(named(vectors.requests))('reqHash: %s', (_name, vector) => {
    expect(reqHash(vector.input)).toBe(vector.reqHash)
    expect(sha256Hex(vector.canonical)).toBe(vector.reqHash)
  })

  it.each(named(vectors.invalidRequests))('reqHash refuses %s', (_name, vector) => {
    expect(() => reqHash(vector.input)).toThrow(InvalidRequestError)
  })

  it.each(named(vectors.responses))('resHash: %s', (_name, vector) => {
    expect(resHash(vector.output)).toBe(vector.resHash)
  })
})

describe('wire vectors', () => {
  it.each(named(wire))('%s', (_name, vector) => {
    const result = decodeMessage(Uint8Array.from(Buffer.from(vector.base64, 'base64')))
    if (vector.expect === 'ok') expect(result).toMatchObject({ ok: true })
    else expect(result).toMatchObject({ ok: false, reason: vector.expect })
  })
})

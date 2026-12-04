import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { type GrantRecord, GrantRegistry, loadRegistry, sameRegistry } from './registry.ts'

const first: GrantRecord = {
  grantId: 'grant-aaaa',
  accountId: '0.0.1001',
  labGrantKey: 'aa'.repeat(32),
  labAccountId: '0.0.2001',
}
const second: GrantRecord = {
  grantId: 'grant-bbbb',
  accountId: '0.0.1002',
  labGrantKey: `02${'bb'.repeat(32)}`,
  labAccountId: '0.0.2002',
}

let path: string

beforeEach(() => {
  path = join(mkdtempSync(join(tmpdir(), 'signer-registry-')), 'nested', 'grants.json')
})

describe('GrantRegistry', () => {
  it('starts empty when the file does not exist', () => {
    expect(GrantRegistry.open(path).list()).toEqual([])
  })

  it('persists every grant it adds, so a new instance sees them', () => {
    const registry = GrantRegistry.open(path)
    registry.add(first)
    registry.add(second)
    expect(GrantRegistry.open(path).list()).toEqual([first, second])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, grants: [first, second] })
  })

  it('finds a grant by its ID', () => {
    const registry = GrantRegistry.open(path)
    registry.add(first)
    expect(registry.find('grant-aaaa')).toEqual(first)
    expect(registry.find('grant-zzzz')).toBeUndefined()
  })

  it('refuses a second grant with the same ID or the same account', () => {
    const registry = GrantRegistry.open(path)
    registry.add(first)
    expect(() => registry.add({ ...second, grantId: first.grantId })).toThrow(/grant-aaaa/)
    expect(() => registry.add({ ...second, accountId: first.accountId })).toThrow(/0\.0\.1001/)
    expect(GrantRegistry.open(path).list()).toEqual([first])
  })

  it('refuses a record that is not well formed', () => {
    const registry = GrantRegistry.open(path)
    expect(() => registry.add({ ...first, grantId: 'NO' })).toThrow(/grantId/)
    expect(() => registry.add({ ...first, accountId: '1001' })).toThrow(/accountId/)
    expect(() => registry.add({ ...first, labAccountId: '0.0.0' })).toThrow(/labAccountId/)
    expect(() => registry.add({ ...first, labGrantKey: 'xyz' })).toThrow(/labGrantKey/)
  })
})

describe('loadRegistry', () => {
  it.each([
    ['not JSON', '{'],
    ['the wrong version', JSON.stringify({ version: 2, grants: [] })],
    ['grants that are not a list', JSON.stringify({ version: 1, grants: {} })],
    ['a malformed record', JSON.stringify({ version: 1, grants: [{ grantId: 'grant-aaaa' }] })],
    ['an extra field', JSON.stringify({ version: 1, grants: [{ ...first, note: 'x' }] })],
  ])('fails loudly on a file with %s', (_name, content) => {
    const bad = join(mkdtempSync(join(tmpdir(), 'signer-bad-')), 'grants.json')
    writeFileSync(bad, content)
    expect(() => loadRegistry(bad)).toThrow(/registry/)
  })
})

describe('sameRegistry', () => {
  it('ignores order', () => {
    expect(sameRegistry([first, second], [second, first])).toBe(true)
  })

  it('notices a different field, a missing grant and an extra grant', () => {
    expect(sameRegistry([first], [{ ...first, labAccountId: '0.0.9' }])).toBe(false)
    expect(sameRegistry([first, second], [first])).toBe(false)
    expect(sameRegistry([first], [first, second])).toBe(false)
  })
})

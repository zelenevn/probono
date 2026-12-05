import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { tempRegistryPath } from '../test/support/fakes.ts'
import {
  type GrantRecord,
  GrantRegistry,
  loadRegistry,
  sameRegistry,
  saveRegistry,
} from './registry.ts'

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
  path = join(dirname(tempRegistryPath('registry')), 'nested', 'grants.json')
})

describe('GrantRegistry', () => {
  it('starts empty when the file does not exist', () => {
    expect(GrantRegistry.open(path).list()).toEqual([])
  })

  it('persists every grant it adds, so a new instance sees them', async () => {
    const registry = GrantRegistry.open(path)
    await registry.add(first)
    await registry.add(second)
    expect(GrantRegistry.open(path).list()).toEqual([first, second])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, grants: [first, second] })
  })

  it('finds a grant by its ID', async () => {
    const registry = GrantRegistry.open(path)
    await registry.add(first)
    expect(registry.find('grant-aaaa')).toEqual(first)
    expect(registry.find('grant-zzzz')).toBeUndefined()
  })

  it('refuses a second grant with the same ID or the same account', async () => {
    const registry = GrantRegistry.open(path)
    await registry.add(first)
    await expect(registry.add({ ...second, grantId: first.grantId })).rejects.toThrow(/grant-aaaa/)
    await expect(registry.add({ ...second, accountId: first.accountId })).rejects.toThrow(
      /0\.0\.1001/,
    )
    expect(GrantRegistry.open(path).list()).toEqual([first])
  })

  it('refuses a record that is not well formed', async () => {
    const registry = GrantRegistry.open(path)
    await expect(registry.add({ ...first, grantId: 'NO' })).rejects.toThrow(/grantId/)
    await expect(registry.add({ ...first, accountId: '1001' })).rejects.toThrow(/accountId/)
    await expect(registry.add({ ...first, labAccountId: '0.0.0' })).rejects.toThrow(/labAccountId/)
    await expect(registry.add({ ...first, labGrantKey: 'xyz' })).rejects.toThrow(/labGrantKey/)
  })

  it('refuses a record with a field it does not know', async () => {
    const registry = GrantRegistry.open(path)
    await expect(registry.add({ ...first, note: 'extra' } as GrantRecord)).rejects.toThrow(
      /unknown fields/,
    )
  })

  it('saves the records it is built from and serves them', async () => {
    const registry = await GrantRegistry.fromRecordsAndSave(path, [first, second])
    expect(registry.list()).toEqual([first, second])
    expect(loadRegistry(path)).toEqual([first, second])
  })
})

describe('saveRegistry', () => {
  it('leaves no temporary file behind when the rename fails', async () => {
    const target = tempRegistryPath('rename')
    mkdirSync(target)
    writeFileSync(join(target, 'occupied'), 'x')
    await expect(saveRegistry(target, [first])).rejects.toThrow()
    expect(readdirSync(dirname(target))).toEqual(['grants.json'])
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
    const bad = tempRegistryPath('bad')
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

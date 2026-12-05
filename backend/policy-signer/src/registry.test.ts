import { writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { tempRegistryPath } from '../test/support/fakes.ts'
import { type GrantRecord, loadRegistry, MemoryGrantRegistry, sameRegistry } from './registry.ts'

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

const third: GrantRecord = {
  grantId: 'grant-cccc',
  accountId: '0.0.1003',
  labGrantKey: 'cc'.repeat(32),
  labAccountId: '0.0.2001',
}

async function registryWith(...records: GrantRecord[]): Promise<MemoryGrantRegistry> {
  const registry = new MemoryGrantRegistry()
  for (const record of records) await registry.inOpeningTurn((turn) => turn.add(record))
  return registry
}

describe('MemoryGrantRegistry', () => {
  it('starts empty', async () => {
    await expect(new MemoryGrantRegistry().list()).resolves.toEqual([])
  })

  it('lists the grants in the order they were added', async () => {
    const registry = await registryWith(first, second)
    await expect(registry.list()).resolves.toEqual([first, second])
  })

  it('finds a grant by its ID', async () => {
    const registry = await registryWith(first)
    await expect(registry.find('grant-aaaa')).resolves.toEqual(first)
    await expect(registry.find('grant-zzzz')).resolves.toBeUndefined()
  })

  it('refuses a second grant with the same ID or the same account', async () => {
    const registry = await registryWith(first)
    await expect(
      registry.inOpeningTurn((turn) => turn.add({ ...second, grantId: first.grantId })),
    ).rejects.toThrow(/grant-aaaa/)
    await expect(
      registry.inOpeningTurn((turn) => turn.add({ ...second, accountId: first.accountId })),
    ).rejects.toThrow(/0\.0\.1001/)
    await expect(registry.list()).resolves.toEqual([first])
  })

  it('refuses a record that is not well formed', async () => {
    const registry = new MemoryGrantRegistry()
    const add = (record: GrantRecord) => registry.inOpeningTurn((turn) => turn.add(record))
    await expect(add({ ...first, grantId: 'NO' })).rejects.toThrow(/grantId/)
    await expect(add({ ...first, accountId: '1001' })).rejects.toThrow(/accountId/)
    await expect(add({ ...first, labAccountId: '0.0.0' })).rejects.toThrow(/labAccountId/)
    await expect(add({ ...first, labGrantKey: 'xyz' })).rejects.toThrow(/labGrantKey/)
    await expect(add({ ...first, note: 'extra' } as GrantRecord)).rejects.toThrow(/unknown fields/)
  })

  it('runs opening turns one at a time', async () => {
    const registry = new MemoryGrantRegistry()
    const order: string[] = []
    let releaseFirst: () => void = () => undefined
    const firstTurn = registry.inOpeningTurn(async () => {
      order.push('first starts')
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      order.push('first ends')
    })
    const secondTurn = registry.inOpeningTurn(async () => {
      order.push('second starts')
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    releaseFirst()
    await Promise.all([firstTurn, secondTurn])
    expect(order).toEqual(['first starts', 'first ends', 'second starts'])
  })

  it('keeps taking turns after a turn fails', async () => {
    const registry = new MemoryGrantRegistry()
    await expect(
      registry.inOpeningTurn(async () => {
        throw new Error('blip')
      }),
    ).rejects.toThrow('blip')
    await expect(registry.inOpeningTurn(async () => 'next')).resolves.toBe('next')
  })

  it('replaces its grants with the ones read from the ledger and passes the read through', async () => {
    const registry = await registryWith(first, second)
    const read = { grants: [{ ...second, labAccountId: '0.0.2009' }, third], skipped: ['x'] }
    await expect(registry.replaceFromLedger(async () => read)).resolves.toBe(read)
    await expect(registry.list()).resolves.toEqual(read.grants)
  })

  it('merges the ledger without dropping anything', async () => {
    const registry = await registryWith(first, second)
    await registry.mergeLedger([{ ...second, labAccountId: '0.0.2009' }, third])
    await expect(registry.list()).resolves.toEqual([
      first,
      { ...second, labAccountId: '0.0.2009' },
      third,
    ])
  })
})

describe('loadRegistry', () => {
  it('reads nothing from a file that does not exist', () => {
    expect(loadRegistry(tempRegistryPath('missing'))).toEqual([])
  })

  it('reads the grants of a well-formed file', () => {
    const path = tempRegistryPath('good')
    writeFileSync(path, JSON.stringify({ version: 1, grants: [first, second] }))
    expect(loadRegistry(path)).toEqual([first, second])
  })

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

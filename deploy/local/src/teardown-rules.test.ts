import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { leftoverProblems, readGrantKeys, receiptsGuard, settledBalance } from './teardown-rules.ts'

describe('receiptsGuard', () => {
  it('refuses while receipts wait in the outbox, naming the volume and --force', () => {
    expect(() => receiptsGuard({ unposted: 3, force: false, volume: 'v_receipts' })).toThrow(
      /3 receipt\(s\).*v_receipts.*--force/,
    )
  })

  it.each([
    ['receipts waiting but --force given', { unposted: 3, force: true }],
    ['an empty outbox', { unposted: 0, force: false }],
    ['no outbox volume at all', { unposted: null, force: false }],
  ])('lets teardown go on with %s', (_label, input) => {
    expect(() => receiptsGuard({ ...input, volume: 'v' })).not.toThrow()
  })
})

describe('readGrantKeys', () => {
  async function keysDir(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'probono-keys-'))
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text)
    return dir
  }

  it('returns nothing when the key folder does not exist', async () => {
    expect(await readGrantKeys(join(tmpdir(), 'probono-no-such-dir'))).toEqual({
      grants: [],
      problems: [],
    })
  })

  it('reads each grant key file and ignores pending and stray files', async () => {
    const dir = await keysDir({
      'grant-0a1b.json': JSON.stringify({ grantId: 'grant-0a1b', accountId: '0.0.7' }),
      'pending-abcd.json': '{}',
      'notes.txt': 'x',
    })
    expect(await readGrantKeys(dir)).toEqual({
      grants: [{ grantId: 'grant-0a1b', accountId: '0.0.7' }],
      problems: [],
    })
  })

  it('reports a broken file by name and still reads the others', async () => {
    const dir = await keysDir({
      'grant-0001.json': '{not json',
      'grant-0002.json': JSON.stringify({ grantId: 'grant-0002' }),
      'grant-0003.json': JSON.stringify({ grantId: 'grant-0003', accountId: '0.0.9' }),
    })
    const read = await readGrantKeys(dir)
    expect(read.grants).toEqual([{ grantId: 'grant-0003', accountId: '0.0.9' }])
    expect(read.problems).toHaveLength(2)
    expect(read.problems[0]).toMatch(/grant-0001\.json/)
    expect(read.problems[1]).toMatch(/grant-0002\.json/)
  })

  it('never puts the file contents, which hold the grant key, into a problem', async () => {
    const dir = await keysDir({ 'grant-0004.json': '{"privateKey":"S3CRETKEY"' })
    const read = await readGrantKeys(dir)
    expect(read.problems.join(' ')).not.toContain('S3CRETKEY')
  })

  it('reads a subfolder-free folder only', async () => {
    const dir = await keysDir({})
    await mkdir(join(dir, 'grant-00ff.json'))
    const read = await readGrantKeys(dir)
    expect(read.grants).toEqual([])
    expect(read.problems).toHaveLength(1)
  })
})

describe('settledBalance', () => {
  function reader(values: bigint[]) {
    let index = 0
    return async () => {
      const value = values[Math.min(index, values.length - 1)] ?? 0n
      index += 1
      return value
    }
  }
  const noWait = async () => {}

  it('returns a value two reads in a row agree on', async () => {
    expect(await settledBalance(reader([0n, 2000n, 2000n]), { maxReads: 5, wait: noWait })).toBe(
      2000n,
    )
  })

  it('does not take a single zero as the answer', async () => {
    expect(await settledBalance(reader([0n, 1000n, 1000n]), { maxReads: 5, wait: noWait })).toBe(
      1000n,
    )
  })

  it('throws when the reads never agree, so teardown keeps its keys', async () => {
    await expect(
      settledBalance(reader([1n, 2n, 3n, 4n]), { maxReads: 4, wait: noWait }),
    ).rejects.toThrow(/agree/)
  })
})

describe('leftoverProblems', () => {
  it('lists every account that still holds USDC or should have been deleted', () => {
    expect(
      leftoverProblems([
        { label: 'grant grant-1 0.0.5', usdc: 1000n, deleted: false, mustBeDeleted: false },
        { label: 'lab 0.0.6', usdc: 0n, deleted: false, mustBeDeleted: true },
        { label: 'donor 0.0.7', usdc: 0n, deleted: true, mustBeDeleted: true },
        { label: 'grant grant-2 0.0.8', usdc: 0n, deleted: false, mustBeDeleted: false },
      ]),
    ).toEqual(['grant grant-1 0.0.5 still holds 0.001 USDC', 'lab 0.0.6 is not deleted'])
  })
})

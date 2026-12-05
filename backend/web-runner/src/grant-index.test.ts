import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scratchDir } from '../test/support/fakes.ts'
import { GrantIndex, type GrantRecord } from './grant-index.ts'

const record = (grantId: string, labAccountId: string): GrantRecord => ({
  grantId,
  accountId: '0.0.9001',
  labAccountId,
  labName: 'amr-lab.labs.probono.eth',
  transactionId: '0.0.2-1796388464-000000001',
  openedAt: '2026-12-05T18:00:00.000Z',
})

let remove: (() => Promise<void>) | undefined

afterEach(async () => {
  await remove?.()
  remove = undefined
})

describe('GrantIndex', () => {
  it('keeps grants in a file and finds them again after a restart', async () => {
    const scratch = await scratchDir()
    remove = scratch.remove
    const path = join(scratch.dir, 'grants.json')
    const index = await GrantIndex.open(path)
    await index.add(record('grant-0000000000000001', '0.0.5005'))
    await index.add(record('grant-0000000000000002', '0.0.6006'))
    const reopened = await GrantIndex.open(path)
    expect(reopened.find('grant-0000000000000001')?.labAccountId).toBe('0.0.5005')
    expect(reopened.find('grant-0000000000000009')).toBeUndefined()
    expect(reopened.forAccount('0.0.6006').map((entry) => entry.grantId)).toEqual([
      'grant-0000000000000002',
    ])
    expect(JSON.parse(await readFile(path, 'utf8')).grants).toHaveLength(2)
    expect((await stat(path)).mode & 0o077).toBe(0)
  })

  it('starts empty when there is no file and refuses a file it cannot read', async () => {
    const scratch = await scratchDir()
    remove = scratch.remove
    expect((await GrantIndex.open(join(scratch.dir, 'none.json'))).forAccount('0.0.5005')).toEqual(
      [],
    )
    const broken = join(scratch.dir, 'broken.json')
    await import('node:fs/promises').then((fs) => fs.writeFile(broken, '{'))
    await expect(GrantIndex.open(broken)).rejects.toThrow(/cannot be read/)
  })

  it('changes nothing in memory when the file cannot be written', async () => {
    const scratch = await scratchDir()
    remove = scratch.remove
    const fs = await import('node:fs/promises')
    const locked = join(scratch.dir, 'locked')
    await fs.mkdir(locked)
    const index = await GrantIndex.open(join(locked, 'grants.json'))
    await fs.chmod(locked, 0o500)
    try {
      await expect(index.add(record('grant-0000000000000001', '0.0.5005'))).rejects.toThrow()
      expect(index.find('grant-0000000000000001')).toBeUndefined()
    } finally {
      await fs.chmod(locked, 0o700)
    }
  })
})

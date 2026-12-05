import { readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scratchDir } from '../test/support/fakes.ts'
import { closeRecordsDir, openRecordsDir } from './records-dir.ts'

let remove: (() => Promise<void>) | undefined

afterEach(async () => {
  await remove?.()
  remove = undefined
})

describe('records folder', () => {
  it('is made owner-only and kept across starts', async () => {
    const scratch = await scratchDir()
    remove = scratch.remove
    const dir = join(scratch.dir, 'records')
    const lines: string[] = []
    await openRecordsDir(dir, (line) => lines.push(line))
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    await openRecordsDir(dir, (line) => lines.push(line))
    expect(lines).toEqual([])
  })

  it('keeps a record whose save failed at shutdown and names it, then again at the next start', async () => {
    const scratch = await scratchDir()
    remove = scratch.remove
    const dir = join(scratch.dir, 'records')
    const lines: string[] = []
    await openRecordsDir(dir, (line) => lines.push(line))
    const record = join(dir, '0.0.7162784-1796388464-000000031.json')
    await writeFile(record, '{"amount":"10000"}')
    await closeRecordsDir(dir, (line) => lines.push(line))
    expect(await readdir(dir)).toEqual(['0.0.7162784-1796388464-000000031.json'])
    expect(lines).toEqual([
      `a call record not saved in the database is kept at ${record}; rebuild its call from it`,
    ])
    await openRecordsDir(dir, (line) => lines.push(line))
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe(lines[0])
  })
})

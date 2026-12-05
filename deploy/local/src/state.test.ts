import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { assertNoEnvironment, stackPaths, writePrivateFile } from './state.ts'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'probono-local-'))
})

describe('assertNoEnvironment', () => {
  it('passes when neither the env file nor the state folder exists', async () => {
    await expect(assertNoEnvironment(stackPaths(root))).resolves.toBeUndefined()
  })

  it('refuses while an env file exists, pointing at teardown', async () => {
    await writeFile(join(root, '.env'), 'A=1\n')
    await expect(assertNoEnvironment(stackPaths(root))).rejects.toThrow(/teardown/)
  })

  it('refuses while the state folder exists, even without an env file', async () => {
    await mkdir(join(root, '.state'))
    await expect(assertNoEnvironment(stackPaths(root))).rejects.toThrow(/teardown/)
  })
})

describe('writePrivateFile', () => {
  it('writes the file readable by its owner only', async () => {
    const path = join(root, 'secret.env')
    await writePrivateFile(path, 'A=1\n')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })

  it('replaces an earlier version and keeps it private', async () => {
    const path = join(root, 'secret.env')
    await writePrivateFile(path, 'A=1\n')
    await writePrivateFile(path, 'A=2\n')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })
})

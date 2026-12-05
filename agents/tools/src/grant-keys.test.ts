import { chmod, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import { assignGrantKey, createGrantKey, loadGrantKey } from './grant-keys.ts'

let root: string
let dir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'probono-keys-'))
  dir = join(root, 'grant-keys')
})

const grant = { grantId: 'grant-0011223344556677', accountId: '0.0.5005', labAccountId: '0.0.4004' }

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.catch((caught: unknown) => caught)
  if (error instanceof ToolsError) return error.reason
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}

describe('the grant key store', () => {
  it('creates the directory readable only by the owner and the key file with mode 0600', async () => {
    const pending = await createGrantKey(dir)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    expect((await stat(pending.path)).mode & 0o777).toBe(0o600)
  })

  it('generates a new ED25519 key for every grant', async () => {
    const first = await createGrantKey(dir)
    const second = await createGrantKey(dir)
    expect(first.publicKeyHex).toMatch(/^[0-9a-f]{64}$/)
    expect(first.publicKeyHex).not.toBe(second.publicKeyHex)
  })

  it('files the key under its grant once the grant is opened, still 0600', async () => {
    const pending = await createGrantKey(dir)
    const path = await assignGrantKey(dir, pending, grant)
    expect(path).toBe(join(dir, `${grant.grantId}.json`))
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await readdir(dir)).toEqual([`${grant.grantId}.json`])
    const loaded = await loadGrantKey(dir, grant.grantId)
    expect(loaded).toMatchObject(grant)
    expect(loaded.privateKey.publicKey.toStringRaw()).toBe(pending.publicKeyHex)
  })

  it('refuses to overwrite the key of a grant it already holds', async () => {
    await assignGrantKey(dir, await createGrantKey(dir), grant)
    expect(await reasonOf(assignGrantKey(dir, await createGrantKey(dir), grant))).toBe(
      'key_store_failed',
    )
  })

  it('answers grant_unknown for a grant without a key file', async () => {
    expect(await reasonOf(loadGrantKey(dir, 'grant-ffffffffffffffff'))).toBe('grant_unknown')
  })

  it('refuses a grant ID that is not a grant ID, so it cannot name another path', async () => {
    expect(await reasonOf(loadGrantKey(dir, '../secrets'))).toBe('grant_unknown')
  })

  it('refuses a key file that others can read', async () => {
    const path = await assignGrantKey(dir, await createGrantKey(dir), grant)
    await chmod(path, 0o644)
    expect(await reasonOf(loadGrantKey(dir, grant.grantId))).toBe('key_store_failed')
  })

  it('refuses a malformed key file without quoting it', async () => {
    const path = await assignGrantKey(dir, await createGrantKey(dir), grant)
    const text = await readFile(path, 'utf8')
    await writeFile(path, text.replace('"privateKey": "', '"privateKey": "zz'), { mode: 0o600 })
    const error = await loadGrantKey(dir, grant.grantId).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ToolsError)
    expect(String(error)).not.toContain(JSON.parse(text).privateKey)
  })
})

import { chmod, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PrivateKey } from '@hiero-ledger/sdk'
import { defsSchema, entityIdPattern } from '@probono/shared'
import { ToolsError } from './errors.ts'

export const GRANT_KEYS_DIR_ENV = 'PROBONO_GRANT_KEYS_DIR'

export type PendingGrantKey = { path: string; publicKeyHex: string }

export type GrantIdentity = { grantId: string; accountId: string; labAccountId: string }

export type GrantKey = GrantIdentity & { privateKey: PrivateKey }

type StoredKey = { publicKey: string; privateKey: string }

const grantIdPattern = new RegExp(defsSchema.$defs.id.pattern)
const OWNER_ONLY_DIR = 0o700
const OWNER_ONLY_FILE = 0o600

export function defaultGrantKeysDir(env: Record<string, string | undefined> = process.env): string {
  const fromEnv = env[GRANT_KEYS_DIR_ENV]
  if (fromEnv) return resolve(fromEnv)
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '.grant-keys')
}

function storeFailed(detail: string, cause?: unknown): ToolsError {
  return new ToolsError('key_store_failed', detail, { cause })
}

async function ownerOnlyDirectory(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true, mode: OWNER_ONLY_DIR })
    await chmod(dir, OWNER_ONLY_DIR)
  } catch (error) {
    throw storeFailed(`cannot prepare the key directory ${dir}`, error)
  }
}

async function writeOwnerOnly(path: string, content: StoredKey | (StoredKey & GrantIdentity)) {
  try {
    await writeFile(path, `${JSON.stringify(content, null, 2)}\n`, {
      mode: OWNER_ONLY_FILE,
      flag: 'wx',
    })
  } catch (error) {
    throw storeFailed(`cannot create the key file ${path}`, error)
  }
}

export async function createGrantKey(dir: string): Promise<PendingGrantKey> {
  await ownerOnlyDirectory(dir)
  const key = PrivateKey.generateED25519()
  const publicKeyHex = key.publicKey.toStringRaw()
  const path = join(dir, `pending-${publicKeyHex}.json`)
  await writeOwnerOnly(path, { publicKey: publicKeyHex, privateKey: key.toStringDer() })
  return { path, publicKeyHex }
}

function grantKeyPath(dir: string, grantId: string): string {
  if (!grantIdPattern.test(grantId)) {
    throw new ToolsError('grant_unknown', `${JSON.stringify(grantId)} is not a grant ID`)
  }
  return join(dir, `${grantId}.json`)
}

async function readKeyFile(path: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw storeFailed(`cannot read the key file ${path}`, error)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw storeFailed(`the key file ${path} is not JSON`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw storeFailed(`the key file ${path} is not an object`)
  }
  return parsed as Record<string, unknown>
}

function parsePrivateKey(text: unknown, path: string): PrivateKey {
  if (typeof text !== 'string') throw storeFailed(`the key file ${path} holds no private key`)
  try {
    return PrivateKey.fromStringDer(text)
  } catch {
    throw storeFailed(`the key file ${path} holds a private key that cannot be read`)
  }
}

export async function assignGrantKey(
  dir: string,
  pending: PendingGrantKey,
  grant: GrantIdentity,
): Promise<string> {
  const path = grantKeyPath(dir, grant.grantId)
  const privateKey = parsePrivateKey((await readKeyFile(pending.path)).privateKey, pending.path)
  await writeOwnerOnly(path, {
    ...grant,
    publicKey: pending.publicKeyHex,
    privateKey: privateKey.toStringDer(),
  })
  try {
    await unlink(pending.path)
  } catch (error) {
    throw storeFailed(`grant ${grant.grantId} is filed, but ${pending.path} remains`, error)
  }
  return path
}

async function assertOwnerOnly(path: string): Promise<void> {
  let mode: number
  try {
    mode = (await stat(path)).mode
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ToolsError('grant_unknown', `no key is stored for this grant at ${path}`)
    }
    throw storeFailed(`cannot read the key file ${path}`, error)
  }
  if ((mode & 0o077) !== 0) {
    throw storeFailed(`the key file ${path} is readable by others; expected mode 0600`)
  }
}

export async function loadGrantKey(dir: string, grantId: string): Promise<GrantKey> {
  const path = grantKeyPath(dir, grantId)
  await assertOwnerOnly(path)
  const stored = await readKeyFile(path)
  const { accountId, labAccountId } = stored
  if (
    stored.grantId !== grantId ||
    typeof accountId !== 'string' ||
    !entityIdPattern.test(accountId) ||
    typeof labAccountId !== 'string' ||
    !entityIdPattern.test(labAccountId)
  ) {
    throw storeFailed(`the key file ${path} does not describe grant ${grantId}`)
  }
  return { grantId, accountId, labAccountId, privateKey: parsePrivateKey(stored.privateKey, path) }
}

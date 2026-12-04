import { mkdtemp, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KeyList, PrivateKey, PublicKey } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { grantKeyList, mirrorKeyOf } from '../test/support/grant-payments.ts'
import { json, notFound } from '../test/support/world.ts'
import { ToolsError } from './errors.ts'
import { loadGrantKey } from './grant-keys.ts'
import { type OpenGrantDeps, openGrant } from './open-grant.ts'
import type { SignerClient } from './signer-client.ts'

const policy = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const otherPolicy = PrivateKey.generateED25519().publicKey
const LAB_ACCOUNT = '0.0.4004'
const GRANT_ACCOUNT = '0.0.5005'
const GRANT_ID = 'grant-0011223344556677'

type AccountKeyFor = (lab: PublicKey) => unknown

let keysDir: string
let requestedLabKey: string | undefined
let accountKeyFor: AccountKeyFor
let mirrorMisses: number
let sleeps: number[]

beforeEach(async () => {
  keysDir = join(await mkdtemp(join(tmpdir(), 'probono-open-')), 'keys')
  requestedLabKey = undefined
  accountKeyFor = (lab) => mirrorKeyOf(grantKeyList({ policy, lab, refund }))
  mirrorMisses = 0
  sleeps = []
})

const fakeSigner: Pick<SignerClient, 'openGrant'> = {
  async openGrant(labGrantKey, labAccountId) {
    expect(labAccountId).toBe(LAB_ACCOUNT)
    requestedLabKey = labGrantKey
    return {
      grantId: GRANT_ID,
      accountId: GRANT_ACCOUNT,
      transactionId: '0.0.2-1796375000-000000001',
    }
  },
}

const mirrorFetch = (async (input: string | URL) => {
  const url = String(input)
  expect(url).toBe(`${config.mirrorNodeUrl}/api/v1/accounts/${GRANT_ACCOUNT}`)
  if (mirrorMisses > 0) {
    mirrorMisses -= 1
    return notFound()
  }
  const lab = PublicKey.fromStringED25519(requestedLabKey ?? '')
  return json({ account: GRANT_ACCOUNT, key: accountKeyFor(lab) })
}) as typeof fetch

function deps(overrides: Partial<OpenGrantDeps> = {}): OpenGrantDeps {
  return {
    signer: fakeSigner,
    keysDir,
    labAccountId: LAB_ACCOUNT,
    policyKeyHex: policy.toStringRaw(),
    fetch: mirrorFetch,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    ...overrides,
  }
}

async function failure(promise: Promise<unknown>): Promise<ToolsError> {
  const error = await promise.catch((caught: unknown) => caught)
  if (error instanceof ToolsError) return error
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}

describe('openGrant', () => {
  it('opens a grant with a new key, checks the account and files the key under the grant', async () => {
    const opened = await openGrant(deps())
    expect(opened).toMatchObject({ grantId: GRANT_ID, accountId: GRANT_ACCOUNT })
    expect(opened.hashscanUrl).toBe(
      'https://hashscan.io/testnet/transaction/0.0.2-1796375000-000000001',
    )
    const stored = await loadGrantKey(keysDir, GRANT_ID)
    expect(stored.privateKey.publicKey.toStringRaw()).toBe(requestedLabKey)
    expect(stored).toMatchObject({ accountId: GRANT_ACCOUNT, labAccountId: LAB_ACCOUNT })
    expect((await stat(opened.keyPath)).mode & 0o777).toBe(0o600)
    expect(await readdir(keysDir)).toEqual([`${GRANT_ID}.json`])
  })

  it('sends a fresh public key every time and never the private key', async () => {
    await openGrant(deps())
    const first = requestedLabKey
    keysDir = join(await mkdtemp(join(tmpdir(), 'probono-open-')), 'keys')
    await openGrant(deps())
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(requestedLabKey).not.toBe(first)
  })

  it('waits for the Mirror Node to show a new account', async () => {
    mirrorMisses = 2
    await openGrant(deps())
    expect(sleeps).toHaveLength(2)
  })

  it('gives up with mirror_error when the account never shows', async () => {
    mirrorMisses = 1_000
    expect((await failure(openGrant(deps()))).reason).toBe('mirror_error')
  })

  it('names the grant, its account and the pending key file when a check fails after opening', async () => {
    mirrorMisses = 1_000
    const error = await failure(openGrant(deps()))
    expect(error.transactionId).toBe('0.0.2-1796375000-000000001')
    expect(error.detail).toContain(GRANT_ID)
    expect(error.detail).toContain(GRANT_ACCOUNT)
    expect(error.detail).toContain(`pending-${requestedLabKey}.json`)
  })

  it('refuses an account whose key has another structure', async () => {
    accountKeyFor = (lab) => mirrorKeyOf(new KeyList([policy, lab, refund], 2))
    const error = await failure(openGrant(deps()))
    expect(error.reason).toBe('grant_key_invalid')
    expect(error.detail).toContain('wrong_structure')
  })

  it('refuses an account whose key names another policy key', async () => {
    accountKeyFor = (lab) => mirrorKeyOf(grantKeyList({ policy: otherPolicy, lab, refund }))
    const error = await failure(openGrant(deps()))
    expect(error.reason).toBe('grant_key_invalid')
    expect(error.detail).toContain('policy_key_mismatch')
  })

  it('refuses an account whose lab key is not the new key', async () => {
    const stranger = PrivateKey.generateED25519().publicKey
    accountKeyFor = () => mirrorKeyOf(grantKeyList({ policy, lab: stranger, refund }))
    const error = await failure(openGrant(deps()))
    expect(error.reason).toBe('grant_key_invalid')
    expect(error.detail).toContain('lab key')
  })

  it('does not file a key under a grant it refused', async () => {
    accountKeyFor = (lab) => mirrorKeyOf(grantKeyList({ policy: otherPolicy, lab, refund }))
    await failure(openGrant(deps()))
    expect(await readdir(keysDir)).not.toContain(`${GRANT_ID}.json`)
  })

  it('refuses a configured policy key that is not a public key', async () => {
    expect((await failure(openGrant(deps({ policyKeyHex: 'abc' })))).reason).toBe('config_invalid')
  })

  it('passes on a signer failure', async () => {
    const signer: Pick<SignerClient, 'openGrant'> = {
      openGrant: async () => {
        throw new ToolsError('signer_unreachable', 'connection refused')
      },
    }
    expect((await failure(openGrant(deps({ signer })))).reason).toBe('signer_unreachable')
  })
})

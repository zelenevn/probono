import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey, PublicKey, Transaction } from '@hiero-ledger/sdk'
import { config, type Message, toMirrorTxId } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { ENDPOINT, PAY_TO, standInNames } from '../test/support/fixtures.ts'
import {
  GRANT_ACCOUNT,
  GRANT_ID,
  grantAccountAnswer,
  LAB_ACCOUNT,
  signerMadePayment,
} from '../test/support/grant-payments.ts'
import { FakeWorld } from '../test/support/world.ts'
import { type CliContext, runCli } from './cli.ts'
import { assignGrantKey, createGrantKey } from './grant-keys.ts'
import type { LabSigner, PaymentRequestBody, SignerClient } from './signer-client.ts'

const policy = PrivateKey.generateED25519()
const refund = PrivateKey.generateED25519().publicKey
const labAccountKey = PrivateKey.generateED25519()
const NODE_1 = 'node-1.providers.probono.eth'

let world: FakeWorld
let dir: string
let out: string[]
let err: string[]
let posted: Message[]
let openedLabKey: string | undefined
let openedWith: LabSigner | undefined
let paymentRequests: PaymentRequestBody[]

async function writeNames(entry: { account?: string; status?: string } = {}) {
  await writeFile(
    join(dir, 'names.json'),
    JSON.stringify({
      block: 1,
      providers: {
        [NODE_1]: { account: PAY_TO, status: 'active', endpoints: { http: ENDPOINT }, ...entry },
      },
    }),
  )
}

beforeEach(async () => {
  world = new FakeWorld()
  dir = await mkdtemp(join(tmpdir(), 'probono-cli-grants-'))
  out = []
  err = []
  posted = []
  openedLabKey = undefined
  openedWith = undefined
  paymentRequests = []
  await writeNames()
})

function signerWith(policyKey: PrivateKey): SignerClient {
  return {
    ...signer,
    async requestPayment(body) {
      paymentRequests.push(body)
      const bytes = await signerMadePayment({
        grantAccountId: GRANT_ACCOUNT,
        payTo: body.payTo,
        amount: BigInt(body.amount),
        signers: [policyKey],
      })
      return {
        approved: true,
        transactionId: toMirrorTxId(String(Transaction.fromBytes(bytes).transactionId)),
        transaction: Buffer.from(bytes).toString('base64'),
        lapsesAt: Math.floor(Date.now() / 1000) + 135,
      }
    },
  }
}

const signer: SignerClient = {
  async openGrant(labGrantKey, _labAccountId, lab) {
    openedLabKey = labGrantKey
    openedWith = lab
    return {
      grantId: GRANT_ID,
      accountId: GRANT_ACCOUNT,
      transactionId: '0.0.2-1796375000-000000001',
    }
  },
  async grant() {
    return {
      grantId: GRANT_ID,
      account: GRANT_ACCOUNT,
      state: 'open',
      accepted: 0n,
      spent: 0n,
      terms: null,
    }
  },
  async policyKey() {
    return { type: 'ED25519', key: policy.publicKey.toStringRaw() }
  },
  async requestPayment(body) {
    paymentRequests.push(body)
    const bytes = await signerMadePayment({
      grantAccountId: GRANT_ACCOUNT,
      payTo: body.payTo,
      amount: BigInt(body.amount),
      signers: [policy],
    })
    return {
      approved: true,
      transactionId: toMirrorTxId(String(Transaction.fromBytes(bytes).transactionId)),
      transaction: Buffer.from(bytes).toString('base64'),
      lapsesAt: Math.floor(Date.now() / 1000) + 135,
    }
  },
}

const mirrorFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input)
  if (url === `${config.mirrorNodeUrl}/api/v1/accounts/${GRANT_ACCOUNT}`) {
    const lab = PublicKey.fromStringED25519(openedLabKey ?? '')
    return grantAccountAnswer({ policy: policy.publicKey, lab, refund })
  }
  return world.fetch(input, init)
}) as typeof fetch

function context(env: Record<string, string> = {}): CliContext {
  return {
    env: {
      AGENT_ACCOUNT_ID: LAB_ACCOUNT,
      AGENT_ACCOUNT_KEY: labAccountKey.toStringDer(),
      AGENT_ENS_NAME: 'lab-a.labs.probono.eth',
      PROBONO_POLICY_KEY: policy.publicKey.toStringRaw(),
      PROBONO_GRANT_KEYS_DIR: join(dir, 'keys'),
      ...standInNames(join(dir, 'names.json')),
      PROBONO_RECORDS_DIR: join(dir, 'records'),
      POLICY_SIGNER_URL: 'http://signer.test',
      ...env,
    },
    fetch: mirrorFetch,
    signer,
    post: async (message) => {
      posted.push(message)
      return { txId: '0.0.4004-1796375000-000000002', sequenceNumber: 7 }
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  }
}

async function storeGrantKey(): Promise<void> {
  const keysDir = join(dir, 'keys')
  await assignGrantKey(keysDir, await createGrantKey(keysDir), {
    grantId: GRANT_ID,
    accountId: GRANT_ACCOUNT,
    labAccountId: LAB_ACCOUNT,
  })
}

const callArgs = [
  'grant-call',
  '--grant',
  GRANT_ID,
  '--provider-name',
  NODE_1,
  '--prompt',
  'Name one prime number.',
  '--model',
  'stub-model',
  '--template',
  'chatml',
  '--max-usdc',
  '0.05',
]

describe('probono open-grant', () => {
  it('opens a grant and prints its IDs and HashScan link', async () => {
    expect(await runCli(['open-grant'], context())).toBe(0)
    const text = out.join('\n')
    expect(text).toContain(GRANT_ID)
    expect(text).toContain(GRANT_ACCOUNT)
    expect(text).toContain('https://hashscan.io/testnet/transaction/0.0.2-1796375000-000000001')
    expect(text).not.toContain(labAccountKey.toStringDer())
  })

  it('signs with the account key and sends the lab name when no token is set', async () => {
    expect(await runCli(['open-grant'], context())).toBe(0)
    expect(openedWith?.labName).toBe('lab-a.labs.probono.eth')
    expect(openedWith?.publicKey).toBe(labAccountKey.publicKey.toStringRaw())
    const bytes = new TextEncoder().encode('probe')
    const signature = await openedWith?.sign(bytes)
    expect(labAccountKey.publicKey.verify(bytes, signature ?? new Uint8Array())).toBe(true)
  })

  it('opens with the token as before when one is set, without the account key', async () => {
    const env = { POLICY_SIGNER_TOKEN: 't'.repeat(40), AGENT_ACCOUNT_KEY: '', AGENT_ENS_NAME: '' }
    expect(await runCli(['open-grant'], context(env))).toBe(0)
    expect(openedWith).toBeUndefined()
  })

  it('needs the lab name to sign without a token', async () => {
    expect(await runCli(['open-grant'], context({ AGENT_ENS_NAME: '' }))).toBe(1)
    expect(err.join('\n')).toContain('AGENT_ENS_NAME')
    expect(openedLabKey).toBeUndefined()
  })

  it('needs the policy key in the configuration', async () => {
    expect(await runCli(['open-grant'], context({ PROBONO_POLICY_KEY: '' }))).toBe(1)
    expect(err.join('\n')).toContain('error config_invalid')
  })
})

describe('probono post-request', () => {
  const args = [
    'post-request',
    '--grant',
    GRANT_ID,
    '--title',
    'Protein folding baseline runs',
    '--spec-uri',
    'https://example.org/specs/p.md',
    '--spec-hash',
    'a1'.repeat(32),
    '--fund-by',
    '1796400000',
    '--spend-by',
    '1797000000',
    '--line',
    `${NODE_1},stub-model,3`,
  ]

  it('publishes the request with live prices and prints the link', async () => {
    await storeGrantKey()
    const code = await runCli(args, context())
    expect(err).toEqual([])
    expect(code).toBe(0)
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({
      type: 'grant.request',
      budget: '30000',
      account: GRANT_ACCOUNT,
      lab: 'lab-a.labs.probono.eth',
      plan: [{ provider: NODE_1, model: 'stub-model', calls: 3, unitPrice: '10000' }],
    })
    expect(out.join('\n')).toContain('budget      0.03 USDC')
    expect(out.join('\n')).toContain(
      'https://hashscan.io/testnet/transaction/0.0.4004-1796375000-000000002',
    )
  })

  it('reads a model name that contains a colon', async () => {
    await storeGrantKey()
    const withColon = [...args.slice(0, -1), `${NODE_1},llama3.2:3b,1`]
    expect(await runCli(withColon, context())).toBe(0)
    expect(posted[0]).toMatchObject({ plan: [{ model: 'llama3.2:3b' }] })
  })

  it('refuses a malformed plan line as a usage error', async () => {
    expect(await runCli([...args.slice(0, -1), `${NODE_1},stub-model`], context())).toBe(2)
  })
})

describe('probono post-result', () => {
  it('posts grant.result and prints the link', async () => {
    await storeGrantKey()
    const args = ['post-result', '--grant', GRANT_ID, '--result-uri', 'https://example.org/r.json']
    expect(await runCli([...args, '--result-hash', 'e5'.repeat(32)], context())).toBe(0)
    expect(posted).toEqual([expect.objectContaining({ type: 'grant.result', grantId: GRANT_ID })])
    expect(out.join('\n')).toContain(
      'https://hashscan.io/testnet/transaction/0.0.4004-1796375000-000000002',
    )
  })
})

describe('probono check-receipt', () => {
  it('reports a missing receipt for a recorded call', async () => {
    await storeGrantKey()
    expect(await runCli(callArgs, context())).toBe(0)
    const transactionId = out.find((line) => line.startsWith('transaction'))?.split(/ +/)[1] ?? ''
    const code = await runCli(['check-receipt', '--transaction', transactionId], {
      ...context(),
      readTopic: async (_topicId, fromSequence) => ({
        messages: [],
        rejected: [],
        nextSequence: fromSequence,
      }),
    })
    expect(err).toEqual([])
    expect(code).toBe(0)
    expect(out.join('\n')).toContain('receipt     missing')
  })
})

describe('probono grant-call', () => {
  it('pays for a call from the grant and prints the transaction', async () => {
    await storeGrantKey()
    const code = await runCli(callArgs, context())
    expect(err).toEqual([])
    expect(code).toBe(0)
    expect(paymentRequests).toHaveLength(1)
    expect(paymentRequests[0]).toMatchObject({ grantId: GRANT_ID, provider: NODE_1 })
    expect(world.paid).toHaveLength(1)
    const text = out.join('\n')
    expect(text).toContain('paid        0.01 USDC')
    expect(text).toMatch(/hashscan {4}https:\/\/hashscan\.io\/testnet\/transaction\/0\.0\.7162784-/)
  })

  it('accepts an ECDSA policy key in the configuration', async () => {
    await storeGrantKey()
    const ecdsaPolicy = PrivateKey.generateECDSA()
    const run = await runCli(callArgs, {
      ...context({ PROBONO_POLICY_KEY: ecdsaPolicy.publicKey.toStringRaw() }),
      signer: signerWith(ecdsaPolicy),
    })
    expect(err).toEqual([])
    expect(run).toBe(0)
  })

  it('refuses a policy key that is neither ED25519 nor compressed ECDSA hex', async () => {
    await storeGrantKey()
    expect(await runCli(callArgs, context({ PROBONO_POLICY_KEY: `04${'ab'.repeat(32)}` }))).toBe(1)
    expect(err.join('\n')).toContain('error config_invalid')
  })

  it.each(['delisted', 'paused'])(
    'refuses a provider whose status is %s before asking the signer',
    async (status) => {
      await storeGrantKey()
      await writeNames({ status })
      expect(await runCli(callArgs, context())).toBe(1)
      expect(err.join('\n')).toContain('error provider_not_active')
      expect(paymentRequests).toEqual([])
    },
  )

  it('refuses an endpoint whose payee is not the account the provider name resolves to', async () => {
    await storeGrantKey()
    await writeNames({ account: '0.0.11718399' })
    expect(await runCli([...callArgs, '--provider', ENDPOINT], context())).toBe(1)
    expect(err.join('\n')).toContain('error quote_invalid')
    expect(paymentRequests).toEqual([])
  })

  it('prints no key in any output of the grant path', async () => {
    expect(await runCli(['open-grant'], context())).toBe(0)
    const keyFile = out
      .find((line) => line.startsWith('key file'))
      ?.slice('key file'.length)
      .trim()
    const stored = JSON.parse(await readFile(keyFile ?? '', 'utf8')) as { privateKey: string }
    await runCli(
      callArgs.map((arg) => (arg === GRANT_ID ? 'grant-0011223344556677' : arg)),
      context(),
    )
    const everything = [...out, ...err].join('\n')
    expect(everything).not.toContain(stored.privateKey)
    expect(everything).not.toContain(PrivateKey.fromStringDer(stored.privateKey).toStringRaw())
    expect(everything).not.toContain(labAccountKey.toStringDer())
    expect(everything).not.toContain(labAccountKey.toStringRaw())
  })

  it('reports a signer refusal with its reason', async () => {
    await storeGrantKey()
    const refusing: SignerClient = {
      ...signer,
      requestPayment: async () => ({ approved: false, reason: 'over_budget' }),
    }
    expect(await runCli(callArgs, { ...context(), signer: refusing })).toBe(1)
    expect(err.join('\n')).toContain('error signer_refused: over_budget')
  })
})

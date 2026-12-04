import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountCreateTransaction, type Client, Hbar, PrivateKey } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { restoredReservations, signerDeps } from '../../../../services/signer/src/app.ts'
import { topicPublisher } from '../../../../services/signer/src/decision-log.ts'
import { hederaAccountCreator, testnetClient } from '../../../../services/signer/src/hedera.ts'
import { transferPreparer } from '../../../../services/signer/src/payment-transfer.ts'
import { openRegistryFromLedger } from '../../../../services/signer/src/rebuild-command.ts'
import { createSignerServer } from '../../../../services/signer/src/server.ts'
import { loadOperator, type Operator } from '../../../../services/signer/src/settings.ts'
import {
  createScratchTopic,
  sendUsdc,
  waitFor,
} from '../../../../services/signer/test/support/testnet.ts'
import { runCli } from '../../src/cli.ts'
import { lookupPayment } from '../../src/mirror.ts'
import { startTestProvider, type TestProvider } from '../support/test-provider.ts'

const SPENDS = [
  'Spends on Hedera testnet, paid by HEDERA_OPERATOR_ID:',
  'one lab account with 5 HBAR, one payee account with no HBAR, two scratch topics,',
  'two grant accounts (about 1.5 HBAR in fees each), one grant.request and one policy.decision',
  'on the scratch topics, and 0.02 USDC into one grant account, of which 0.01 USDC is paid',
  'to the payee through Blocky402 (the facilitator pays that fee); the rest stays.',
  'Throwaway policy key, refund key, bearer token and lab keys; never POLICY_KEY,',
  'REFUND_KEY, POLICY_SIGNER_TOKEN or the configured topics.',
].join(' ')

const PROVIDER_NAME = 'node-1.probono.eth'
const LAB_NAME = 'lab-tools-test.probono.eth'
const UNIT_PRICE = 10_000n
const CALLS = 2n

const policyKey = PrivateKey.generateED25519()
const refundKey = PrivateKey.generateED25519()
const labAccountKey = PrivateKey.generateED25519()
const grantsToken = randomBytes(32).toString('hex')

let runDir: string
let operator: Operator
let client: Client
let server: Server
let provider: TestProvider
let env: Record<string, string>
let labAccountId: string
let payeeAccountId: string
let grant: { grantId: string; accountId: string }
const evidence: Record<string, unknown> = {}

async function record(name: string, value: unknown): Promise<void> {
  evidence[name] = value
  await writeFile(join(runDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
}

async function createAccount(key: PrivateKey, hbar: number, memo: string): Promise<string> {
  const response = await new AccountCreateTransaction()
    .setKeyWithoutAlias(key.publicKey)
    .setInitialBalance(new Hbar(hbar))
    .setMaxAutomaticTokenAssociations(-1)
    .setAccountMemo(memo)
    .execute(client)
  const accountId = (await response.getReceipt(client)).accountId?.toString()
  if (!accountId) throw new Error('the account creation receipt names no account')
  return accountId
}

async function cli(args: string[], overrides: Record<string, string> = {}) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, {
    env: { ...env, ...overrides },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  })
  const text = [...out, ...err].join('\n')
  console.log(`$ probono ${args.join(' ')}\n${text}`)
  return { code, out, err, text }
}

function field(lines: string[], name: string): string {
  const line = lines.find((entry) => entry.startsWith(`${name} `))
  if (!line) throw new Error(`no ${name} line in ${JSON.stringify(lines)}`)
  return line.slice(name.length).trim().split(' ')[0] ?? ''
}

async function signerView(grantId: string) {
  const response = await fetch(`${env.POLICY_SIGNER_URL}/grants/${grantId}`)
  return (await response.json()) as Record<string, unknown>
}

beforeAll(async () => {
  console.log(SPENDS)
  runDir = await mkdtemp(join(tmpdir(), 'tools-grant-path-'))
  console.log(`evidence in ${join(runDir, 'evidence.json')}`)
  operator = await loadOperator(process.env)
  client = testnetClient(operator)
  const requestTopicId = await createScratchTopic(client, 'tools-requests')
  const receiptTopicId = await createScratchTopic(client, 'tools-receipts')
  labAccountId = await createAccount(labAccountKey, 5, 'probono:tools-test:lab')
  payeeAccountId = await createAccount(PrivateKey.generateED25519(), 0, 'probono:tools-test:payee')
  provider = await startTestProvider({ payTo: payeeAccountId, amount: UNIT_PRICE })
  const names = join(runDir, 'names.json')
  await writeFile(
    names,
    JSON.stringify({
      block: 1,
      providers: {
        [PROVIDER_NAME]: { account: payeeAccountId, status: 'active', endpoint: provider.url },
        [LAB_NAME]: { account: labAccountId, status: 'active' },
      },
    }),
  )
  const settings = {
    policyKey,
    refundKey,
    grantsToken,
    maxOpenGrants: 50,
    operatorAccountId: operator.operatorAccountId,
    facilitatorFeePayer: config.facilitator.feePayer,
    usdcTokenId: config.usdc.tokenId,
    requestTopicId,
    receiptTopicId,
    providerDirectoryPath: names,
    perCallCap: null,
    mirrorNodeUrl: config.mirrorNodeUrl,
  }
  const { registry } = await openRegistryFromLedger({
    operatorAccountId: operator.operatorAccountId,
    policyPublicKeyHex: policyKey.publicKey.toStringRaw(),
    registryPath: join(runDir, 'grants.json'),
  })
  const reservations = await restoredReservations({ settings, registry })
  server = createSignerServer(
    signerDeps({
      settings,
      registry,
      reservations,
      createAccount: hederaAccountCreator(client),
      prepareTransfer: transferPreparer(client, policyKey),
      publish: topicPublisher(client, receiptTopicId),
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  env = {
    HEDERA_NETWORK: 'testnet',
    AGENT_ACCOUNT_ID: labAccountId,
    AGENT_ACCOUNT_KEY: labAccountKey.toStringDer(),
    AGENT_ENS_NAME: LAB_NAME,
    POLICY_SIGNER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    POLICY_SIGNER_TOKEN: grantsToken,
    PROBONO_POLICY_KEY: policyKey.publicKey.toStringRaw(),
    PROBONO_GRANT_KEYS_DIR: join(runDir, 'grant-keys'),
    PROBONO_NAME_DIRECTORY: names,
    PROBONO_RECORDS_DIR: join(runDir, 'records'),
    REQUEST_FEED_TOPIC_ID: requestTopicId,
    RECEIPT_LOG_TOPIC_ID: receiptTopicId,
  }
  await record('run', { labAccountId, payeeAccountId, requestTopicId, receiptTopicId })
})

afterAll(async () => {
  await provider?.close()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  client?.close()
})

describe('the lab side of a grant, from the command line', () => {
  it('opens a grant and files its key readable only by the owner', async () => {
    const run = await cli(['open-grant'])
    expect(run.code).toBe(0)
    grant = { grantId: field(run.out, 'grant'), accountId: field(run.out, 'account') }
    const keyPath = field(run.out, 'key file')
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600)
    expect(run.text).not.toContain(labAccountKey.toStringDer())
    const stored = JSON.parse(await readFile(keyPath, 'utf8')) as { privateKey: string }
    expect(run.text).not.toContain(stored.privateKey)
    await record('opened', { ...grant, transactionId: field(run.out, 'transaction') })
  })

  it('refuses a grant whose account names another policy key', async () => {
    const other = PrivateKey.generateED25519().publicKey.toStringRaw()
    const run = await cli(['open-grant'], { PROBONO_POLICY_KEY: other })
    expect(run.code).toBe(1)
    expect(run.text).toContain('error grant_key_invalid: policy_key_mismatch')
  })

  it('publishes the request with the live price', async () => {
    const now = Math.floor(Date.now() / 1000)
    const run = await cli([
      'post-request',
      '--grant',
      grant.grantId,
      '--title',
      'Tools network test',
      '--spec-uri',
      'https://example.org/specs/tools-network-test.md',
      '--spec-hash',
      'e'.repeat(64),
      '--fund-by',
      String(now + 900),
      '--spend-by',
      String(now + 3_600),
      '--line',
      `${PROVIDER_NAME},stub-model,${CALLS}`,
    ])
    expect(run.code).toBe(0)
    expect(run.text).toContain('budget      0.02 USDC')
    await record('request', { transactionId: field(run.out, 'transaction') })
    await waitFor(
      () => signerView(grant.grantId),
      (view) => view.state === 'open',
      'the signer to see the request',
    )
  })

  it('pays for a call from the grant once a plain transfer has funded it', async () => {
    const funding = await sendUsdc(
      client,
      operator.operatorAccountId,
      grant.accountId,
      UNIT_PRICE * CALLS,
    )
    await record('funding', { transactionId: funding })
    await waitFor(
      () => signerView(grant.grantId),
      (view) => view.state === 'active',
      'the grant to become active',
    )
    const run = await cli([
      'grant-call',
      '--grant',
      grant.grantId,
      '--provider-name',
      PROVIDER_NAME,
      '--prompt',
      'Name one prime number.',
      '--model',
      'stub-model',
      '--template',
      'chatml',
      '--max-usdc',
      '0.01',
    ])
    expect(run.code).toBe(0)
    const transactionId = field(run.out, 'transaction')
    await record('payment', { transactionId })
    const status = await waitFor(
      () =>
        lookupPayment(transactionId, {
          payTo: payeeAccountId,
          asset: config.usdc.tokenId,
          amount: UNIT_PRICE,
        }),
      (found) => found.found,
      'the payment on the Mirror Node',
    )
    expect(status).toEqual({ found: true, result: 'SUCCESS' })
    const view = await waitFor(
      () => signerView(grant.grantId),
      (current) => current.spent === UNIT_PRICE.toString() && current.reserved === '0',
      'the signer to count the payment as spent',
    )
    await record('signer view', view)
    expect(view.payments).toEqual([
      expect.objectContaining({ transactionId, amount: UNIT_PRICE.toString() }),
    ])
  })
})

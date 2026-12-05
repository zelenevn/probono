import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from '@hiero-ledger/proto'
import {
  AccountDeleteTransaction,
  AccountId,
  Client,
  Hbar,
  PrecheckStatusError,
  PrivateKey,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, type GrantFunding, readTopic } from '@probono/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testnetClient } from '../../../../backend/policy-signer/src/hedera.ts'
import { loadOperator, type Operator } from '../../../../backend/policy-signer/src/settings.ts'
import {
  createAccount,
  createScratchTopic,
  sendUsdc,
  waitFor,
} from '../../../../backend/policy-signer/test/support/testnet.ts'
import { loadPayerAccount, type PayerAccount } from '../../src/account.ts'
import { runCli } from '../../src/cli.ts'
import { signTransfer } from '../../src/fund-grant.ts'
import { readUsdcBalance } from '../../src/grant-account.ts'
import { hederaPoster, hederaSubmitter } from '../../src/hedera-post.ts'
import { lookupPayment } from '../../src/mirror.ts'
import { readHbarBalance, withdrawAgentAccount } from '../../src/owner.ts'
import { publish } from '../../src/publish.ts'

const SPENDS = [
  'Spends on Hedera testnet, paid by HEDERA_OPERATOR_ID:',
  'one throwaway owner account with 8 HBAR and 0.01 USDC from the operator, one scratch topic.',
  'The owner creates one agent account with 3 HBAR, gives it 0.01 USDC, refills it with 0.5 HBAR',
  'for the revoke proof, and takes everything back. At the end the owner returns its USDC to the',
  'operator and both throwaway accounts are deleted into the operator, so only fees are spent.',
  'Never AGENT_ACCOUNT_*, POLICY_KEY, the configured topics or the swap pool.',
].join(' ')

const OWNER_HBAR = 8
const AGENT_HBAR = '3'
const USDC = 10_000n
const GIFT = 2_000n
const DONOR_NAME = 'owner-test.donors.probono.eth'

const ownerKey = PrivateKey.generateED25519()
let operator: Operator
let client: Client
let ownerClient: Client
let ownerId: string
let topicId: string
let runDir: string
let ownerEnv: Record<string, string>
let agentId: string | undefined
let agentKeyFile: string
let agent: PayerAccount
const evidence: Record<string, unknown> = {}

async function record(name: string, value: unknown): Promise<void> {
  evidence[name] = value
  console.log(`evidence ${name}: ${JSON.stringify(value)}`)
  await writeFile(join(runDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
}

async function cli(args: string[]) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, {
    env: ownerEnv,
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

function transactions(lines: string[]): string[] {
  return lines
    .filter((line) => line.startsWith('transaction '))
    .map((line) => line.slice(12).trim())
}

type MirrorAccount = { key?: unknown; balance?: { balance?: number } }

async function mirrorAccount(accountId: string): Promise<MirrorAccount> {
  const response = await fetch(`${config.mirrorNodeUrl}/api/v1/accounts/${accountId}`)
  if (!response.ok) throw new Error(`Mirror Node HTTP ${response.status}`)
  return (await response.json()) as MirrorAccount
}

type MirrorTransaction = { result?: string; transaction_id?: string }

async function mirrorTransaction(transactionId: string): Promise<MirrorTransaction> {
  const response = await fetch(`${config.mirrorNodeUrl}/api/v1/transactions/${transactionId}`)
  if (!response.ok) throw new Error(`Mirror Node HTTP ${response.status}`)
  const body = (await response.json()) as { transactions?: MirrorTransaction[] }
  const found = body.transactions?.[0]
  if (!found) throw new Error('not found')
  return found
}

function signersOf(bytes: Uint8Array): string[] {
  const list = proto.TransactionList.decode(bytes)
  const keys = new Set<string>()
  for (const entry of list.transactionList) {
    const signed = proto.SignedTransaction.decode(entry.signedTransactionBytes ?? new Uint8Array())
    for (const pair of signed.sigMap?.sigPair ?? []) {
      keys.add(Buffer.from(pair.pubKeyPrefix ?? new Uint8Array()).toString('hex'))
    }
  }
  return [...keys]
}

function hbarOf(accountId: string): Promise<bigint> {
  return readHbarBalance(accountId)
}

function oneTinybarFromAgent(signer: PrivateKey) {
  const agentAccount = AccountId.fromString(agentId ?? '')
  const transfer = new TransferTransaction()
    .addHbarTransfer(agentAccount, Hbar.fromTinybars(-1))
    .addHbarTransfer(AccountId.fromString(ownerId), Hbar.fromTinybars(1))
    .setTransactionId(TransactionId.generate(agentAccount))
    .freezeWith(client)
  return transfer.sign(signer)
}

async function submitPlain(bytes: Uint8Array): Promise<{ status: string; transactionId: string }> {
  const plain = Client.forTestnet()
  const signed = TransferTransaction.fromBytes(bytes)
  const transactionId = signed.transactionId?.toString() ?? ''
  try {
    const response = await signed.execute(plain)
    const receipt = await response.getReceiptQuery().setValidateStatus(false).execute(plain)
    return { status: receipt.status.toString(), transactionId }
  } catch (error) {
    if (error instanceof PrecheckStatusError) {
      return { status: error.status.toString(), transactionId }
    }
    throw error
  } finally {
    plain.close()
  }
}

beforeAll(async () => {
  console.log(SPENDS)
  runDir = await mkdtemp(join(tmpdir(), 'tools-owner-'))
  console.log(`evidence in ${join(runDir, 'evidence.json')}`)
  await writeFile(join(runDir, 'owner.key'), `${ownerKey.toStringDer()}\n`, { mode: 0o600 })
  operator = await loadOperator(process.env)
  client = testnetClient(operator)
  ownerId = await createAccount(client, ownerKey, OWNER_HBAR, 'probono:tools-test:owner')
  ownerClient = Client.forTestnet().setOperator(ownerId, ownerKey)
  const funding = await sendUsdc(client, operator.operatorAccountId, ownerId, USDC)
  topicId = await createScratchTopic(client, 'owner-test')
  ownerEnv = {
    HEDERA_NETWORK: 'testnet',
    OWNER_ACCOUNT_ID: ownerId,
    OWNER_ACCOUNT_KEY: ownerKey.toStringDer(),
  }
  await record('run', {
    owner: ownerId,
    ownerFundedHbar: OWNER_HBAR,
    ownerUsdcFunding: funding,
    scratchTopic: topicId,
  })
})

afterAll(async () => {
  if (!ownerClient) return
  const cleanup: Record<string, unknown> = {}
  try {
    if (agentId) {
      const owner = { accountId: ownerId, privateKey: ownerKey }
      cleanup.agentWithdraw = await withdrawAgentAccount(agentId, owner).then(
        (done) => done.steps,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      const deleted = await (
        await new AccountDeleteTransaction()
          .setAccountId(agentId)
          .setTransferAccountId(ownerId)
          .freezeWith(ownerClient)
          .sign(ownerKey)
      ).execute(ownerClient)
      cleanup.agentDelete = {
        transactionId: deleted.transactionId.toString(),
        status: (await deleted.getReceipt(ownerClient)).status.toString(),
      }
    }
    const usdc = await waitFor(
      () => readUsdcBalance(ownerId),
      (balance) => balance >= USDC,
      'the owner USDC back at its full amount',
    ).catch(() => readUsdcBalance(ownerId))
    if (usdc > 0n) {
      cleanup.usdcReturned = {
        amount: usdc.toString(),
        transactionId: await sendUsdc(ownerClient, ownerId, operator.operatorAccountId, usdc),
      }
    }
    const before = await hbarOf(ownerId).catch(() => -1n)
    const deleted = await new AccountDeleteTransaction()
      .setAccountId(ownerId)
      .setTransferAccountId(operator.operatorAccountId)
      .execute(ownerClient)
    cleanup.ownerDelete = {
      hbarBeforeDelete: before.toString(),
      transactionId: deleted.transactionId.toString(),
      status: (await deleted.getReceipt(ownerClient)).status.toString(),
    }
  } catch (error) {
    cleanup.error = error instanceof Error ? error.message : String(error)
  } finally {
    await record('cleanup', cleanup)
    ownerClient.close()
    client?.close()
  }
})

describe('an agent account the owner controls', () => {
  it('creates a 1-of-2 agent account, and the Mirror Node shows the key', async () => {
    const keysDir = join(runDir, 'agent-keys')
    const created = await cli([
      'owner-create-agent',
      '--hbar',
      AGENT_HBAR,
      '--usdc',
      '--key-dir',
      keysDir,
    ])
    expect(created.code).toBe(0)
    agentId = field(created.out, 'account')
    agentKeyFile = field(created.out, 'key file')
    expect(created.text).not.toContain((await readFile(agentKeyFile, 'utf8')).trim())
    expect(created.text).not.toContain(ownerKey.toStringDer())
    const gift = await sendUsdc(ownerClient, ownerId, agentId, USDC)
    await record('create', {
      agent: agentId,
      transactions: transactions(created.out),
      ownerUsdcToAgent: gift,
    })
    await waitFor(
      () => mirrorAccount(agentId ?? ''),
      (account) => account.key !== undefined,
      'the agent account on the Mirror Node',
    )
    const checked = await cli(['owner-check-agent', '--account', agentId])
    expect(checked.code).toBe(0)
    expect(checked.text).toContain(`owner ${ownerKey.publicKey.toStringRaw()}`)
    await record('check', { key: (await mirrorAccount(agentId)).key, output: checked.out })
  })

  it("gives USDC the way fund-grant does and posts a message with the agent's key alone", async () => {
    const keyText = (await readFile(agentKeyFile, 'utf8')).trim()
    agent = await loadPayerAccount({ AGENT_ACCOUNT_ID: agentId ?? '', AGENT_ACCOUNT_KEY: keyText })
    await waitFor(
      () => readUsdcBalance(agent.accountId),
      (balance) => balance === USDC,
      'the agent USDC on the Mirror Node',
    )
    const grantId = `owner-test-${randomBytes(4).toString('hex')}`
    const transfer = await signTransfer({ account: ownerId, grantId }, GIFT, { donor: agent })
    expect(signersOf(transfer.bytes)).toEqual([agent.privateKey.publicKey.toStringRaw()])
    await hederaSubmitter(agent)(transfer.bytes)
    const status = await waitFor(
      () =>
        lookupPayment(transfer.transactionId, {
          payTo: ownerId,
          asset: config.usdc.tokenId,
          amount: GIFT,
        }),
      (found) => found.found,
      'the agent transfer on the Mirror Node',
    )
    expect(status).toEqual({ found: true, result: 'SUCCESS' })
    const message: GrantFunding = {
      v: 1,
      type: 'grant.funding',
      grantId,
      donor: DONOR_NAME,
      amount: GIFT.toString(),
      txId: transfer.transactionId,
      checks: { labName: true, accountKey: true, providers: true, budget: true, mandate: true },
    }
    const posted = await publish(message, hederaPoster(agent, topicId))
    const read = await waitFor(
      () => readTopic({ topicId }),
      (topic) => topic.messages.some((entry) => entry.sequenceNumber === posted.sequenceNumber),
      'the agent message on the scratch topic',
    )
    const entry = read.messages.find((item) => item.sequenceNumber === posted.sequenceNumber)
    expect(entry?.payer).toBe(agentId)
    await record('agentAlone', {
      usdcTransfer: transfer.transactionId,
      usdcTransferSigners: signersOf(transfer.bytes),
      topicMessage: posted.txId,
      sequenceNumber: posted.sequenceNumber,
      payer: entry?.payer,
    })
  })

  it("withdraws all USDC and HBAR to the owner with the owner's key alone", async () => {
    const id = agentId ?? ''
    const ownerUsdcBefore = await readUsdcBalance(ownerId)
    const agentHbar = await hbarOf(id)
    const withdrawn = await cli(['owner-withdraw', '--account', id])
    expect(withdrawn.code).toBe(0)
    const ids = transactions(withdrawn.out)
    expect(ids).toHaveLength(2)
    for (const transactionId of ids) {
      expect(transactionId.startsWith(`${ownerId}-`)).toBe(true)
      const found = await waitFor(
        () => mirrorTransaction(transactionId),
        (tx) => tx.result !== undefined,
        `withdrawal ${transactionId}`,
      )
      expect(found.result).toBe('SUCCESS')
    }
    await waitFor(
      () => hbarOf(id),
      (balance) => balance === 0n,
      'the agent HBAR at zero',
    )
    const usdcAfter = await waitFor(
      () => readUsdcBalance(id),
      (balance) => balance === 0n,
      'the agent USDC at zero',
    )
    const ownerUsdcAfter = await readUsdcBalance(ownerId)
    expect(ownerUsdcAfter - ownerUsdcBefore).toBe(USDC - GIFT)
    await record('withdraw', {
      transactions: ids,
      agentHbarBefore: agentHbar.toString(),
      agentUsdcAfter: usdcAfter.toString(),
      ownerUsdcGained: (ownerUsdcAfter - ownerUsdcBefore).toString(),
      env: Object.keys(ownerEnv),
    })
  })

  it("takes the agent's key off: the agent's signature is then refused and the owner's accepted", async () => {
    const id = agentId ?? ''
    const refill = await new TransferTransaction()
      .addHbarTransfer(ownerId, new Hbar(-0.5))
      .addHbarTransfer(id, new Hbar(0.5))
      .execute(ownerClient)
    await refill.getReceipt(ownerClient)
    const beforeRevoke = await submitPlain((await oneTinybarFromAgent(agent.privateKey)).toBytes())
    expect(beforeRevoke.status).toBe('SUCCESS')
    const revoked = await cli(['owner-revoke', '--account', id])
    expect(revoked.code).toBe(0)
    const refused = await submitPlain((await oneTinybarFromAgent(agent.privateKey)).toBytes())
    expect(refused.status).toBe('INVALID_SIGNATURE')
    const accepted = await submitPlain((await oneTinybarFromAgent(ownerKey)).toBytes())
    expect(accepted.status).toBe('SUCCESS')
    await waitFor(
      () => mirrorAccount(id),
      (account) =>
        JSON.stringify(account.key).includes(ownerKey.publicKey.toStringRaw()) &&
        (account.key as { _type?: string })._type === 'ED25519',
      'the owner key alone on the Mirror Node',
    )
    const checked = await cli(['owner-check-agent', '--account', id])
    expect(checked.code).toBe(1)
    expect(checked.text).toContain("the owner's key alone")
    await record('revoke', {
      refill: refill.transactionId.toString(),
      agentSignedBeforeRevoke: beforeRevoke,
      revoke: transactions(revoked.out),
      agentSignedAfterRevoke: refused,
      ownerSignedAfterRevoke: accepted,
      keyOnMirror: (await mirrorAccount(id)).key,
    })
  })
})

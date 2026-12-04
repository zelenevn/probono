import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config, reqHash, resHash } from '@probono/shared'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadPayerAccount, type PayerAccount } from '../../src/account.ts'
import { runCli } from '../../src/cli.ts'
import { ToolsError } from '../../src/errors.ts'
import { lookupPayment } from '../../src/mirror.ts'
import { paidCall } from '../../src/paid-call.ts'
import { singleKeyPaymentSigner } from '../../src/payer.ts'
import { sampleRequest } from '../support/fixtures.ts'
import { startTestProvider, type TestProvider } from '../support/test-provider.ts'
import { RecordingSigner } from '../support/world.ts'

const AMOUNT = 10_000n
const transactionIdForm = /0\.0\.[0-9]+-[0-9]+-[0-9]{9}/

let payer: PayerAccount
let payTo: string
let provider: TestProvider | undefined
const log = (line: string) => process.stdout.write(`[provider] ${line}\n`)

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value || value.includes('xxxxx')) throw new Error(`set ${name} to run the network tests`)
  return value
}

beforeAll(async () => {
  payTo = requireEnv('PROVIDER_ACCOUNT_ID')
  payer = await loadPayerAccount(process.env)
})

afterEach(async () => {
  await provider?.close()
  provider = undefined
})

async function confirmedSuccess(transactionId: string): Promise<string> {
  const expected = { payTo, asset: config.usdc.tokenId, amount: AMOUNT }
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const status = await lookupPayment(transactionId, expected)
    if (status.found) return status.result
    await new Promise((done) => setTimeout(done, 2_000))
  }
  return 'NOT_FOUND'
}

async function payerDebits(sinceSeconds: number): Promise<string[]> {
  const url = new URL(`/api/v1/transactions`, config.mirrorNodeUrl)
  url.searchParams.set('account.id', payer.accountId)
  url.searchParams.set('timestamp', `gte:${sinceSeconds}`)
  url.searchParams.set('order', 'asc')
  url.searchParams.set('limit', '100')
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`Mirror Node returned ${response.status}`)
  const body = (await response.json()) as {
    transactions: {
      transaction_id: string
      result: string
      token_transfers?: { token_id: string; account: string; amount: number }[]
    }[]
  }
  return body.transactions
    .filter(
      (transaction) =>
        transaction.result === 'SUCCESS' &&
        (transaction.token_transfers ?? []).some(
          (transfer) =>
            transfer.token_id === config.usdc.tokenId &&
            transfer.account === payer.accountId &&
            transfer.amount < 0,
        ),
    )
    .map((transaction) => transaction.transaction_id)
}

describe('stage 1: one paid call from the command line', () => {
  it('pays the test provider in USDC and prints a HashScan link', async () => {
    provider = await startTestProvider({ payTo, amount: AMOUNT, log })
    const recordsDir = await mkdtemp(join(tmpdir(), 'probono-network-'))
    const out: string[] = []
    const err: string[] = []
    const code = await runCli(
      [
        'call',
        '--provider',
        provider.url,
        '--prompt',
        'Name one prime number.',
        '--model',
        'stub-model',
        '--template',
        'chatml',
        '--max-usdc',
        '0.01',
      ],
      {
        env: { ...process.env, PROBONO_RECORDS_DIR: recordsDir },
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    )
    process.stdout.write(`${out.join('\n')}\n${err.join('\n')}\n`)
    expect(code).toBe(0)
    const transactionId = out.join('\n').match(transactionIdForm)?.[0] ?? ''
    expect(out.join('\n')).toContain(`https://hashscan.io/testnet/transaction/${transactionId}`)
    expect(await confirmedSuccess(transactionId)).toBe('SUCCESS')

    const files = await readdir(recordsDir)
    expect(files).toEqual([`${transactionId}.json`])
    const record = JSON.parse(await readFile(join(recordsDir, files[0] ?? ''), 'utf8'))
    expect(record.reqHash).toBe(reqHash(record.request))
    expect(record.resHash).toBe(resHash(record.answer))
  })
})

describe('stage 2: never pay twice', () => {
  it('retries a dropped connection with the same transaction id and is debited once', async () => {
    provider = await startTestProvider({
      payTo,
      amount: AMOUNT,
      faultsAfterSettlement: ['drop'],
      log,
    })
    const startedSeconds = Math.floor(Date.now() / 1000) - 15
    const signer = new RecordingSigner(singleKeyPaymentSigner(payer))
    const recordsDir = await mkdtemp(join(tmpdir(), 'probono-network-'))

    const result = await paidCall(provider.url, sampleRequest, signer, {
      maxAmount: AMOUNT,
      recordsDir,
    })
    process.stdout.write(`retried call ${result.transactionId} ${result.hashscanUrl}\n`)

    expect(signer.signed).toHaveLength(1)
    expect(provider.paidRequests).toEqual([result.transactionId, result.transactionId])
    expect(provider.settlements).toEqual([result.transactionId])
    expect(await confirmedSuccess(result.transactionId)).toBe('SUCCESS')
    await new Promise((done) => setTimeout(done, 5_000))
    expect(await payerDebits(startedSeconds)).toEqual([result.transactionId])
  })

  it('ends with paid_but_no_answer after settlement and builds no second payment', async () => {
    provider = await startTestProvider({
      payTo,
      amount: AMOUNT,
      faultsAfterSettlement: ['fail', 'fail', 'fail', 'fail'],
      log,
    })
    const signer = new RecordingSigner(singleKeyPaymentSigner(payer))
    const recordsDir = await mkdtemp(join(tmpdir(), 'probono-network-'))

    let error: unknown
    try {
      await paidCall(provider.url, sampleRequest, signer, {
        maxAmount: AMOUNT,
        recordsDir,
        retryDelayMs: 1_000,
      })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(ToolsError)
    const failure = error as ToolsError
    process.stdout.write(`paid_but_no_answer ${failure.transactionId}\n`)
    expect(failure.reason).toBe('paid_but_no_answer')
    expect(signer.signed).toHaveLength(1)
    expect(failure.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(provider.settlements).toEqual([failure.transactionId])
    expect(await confirmedSuccess(failure.transactionId ?? '')).toBe('SUCCESS')
    expect(await readdir(recordsDir)).toEqual([])
  })
})

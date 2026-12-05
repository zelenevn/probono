import {
  AccountId,
  Client,
  type PrivateKey,
  type Transaction,
  TransactionId,
} from '@hiero-ledger/sdk'
import { toMirrorTxId } from '@probono/shared'
import type { Sleep } from './clock.ts'
import { ToolsError } from './errors.ts'
import type { SubmitTransfer } from './publish.ts'

const SUBMIT_ATTEMPTS = 3
const POLL_MS = 3_000
const GRACE_MS = 15_000
export const MS_PER_SECOND = 1_000
const LAPSE_MARGIN_SECONDS = 1

export type Signed = { bytes: Uint8Array; transactionId: string; lapsesAt: number }

export type Signer = { accountId: string; privateKey: PrivateKey }

export async function signOnce(
  transaction: Transaction,
  signer: Signer,
  validSeconds: number,
): Promise<Signed> {
  const transactionId = TransactionId.generate(AccountId.fromString(signer.accountId))
  const client = Client.forTestnet()
  try {
    const frozen = transaction
      .setTransactionId(transactionId)
      .setTransactionValidDuration(validSeconds)
      .freezeWith(client)
    const signed = await frozen.sign(signer.privateKey)
    const validStart = transactionId.validStart
    if (!validStart) throw new ToolsError('unexpected_error', 'the transaction has no valid start')
    return {
      bytes: signed.toBytes(),
      transactionId: toMirrorTxId(transactionId.toString()),
      lapsesAt: validStart.seconds.toNumber() + validSeconds + LAPSE_MARGIN_SECONDS,
    }
  } finally {
    client.close()
  }
}

export async function submitWithRetries(
  bytes: Uint8Array,
  submit: SubmitTransfer,
  sleep: Sleep,
): Promise<unknown> {
  let lastError: unknown
  for (let attempt = 1; attempt <= SUBMIT_ATTEMPTS; attempt += 1) {
    try {
      await submit(bytes)
      return undefined
    } catch (error) {
      if (error instanceof Error && error.message.includes('DUPLICATE_TRANSACTION'))
        return undefined
      lastError = error
      if (error instanceof ToolsError && error.reason === 'funding_failed') return lastError
      if (attempt < SUBMIT_ATTEMPTS) await sleep(POLL_MS * attempt)
    }
  }
  return lastError
}

export async function pollLedger<T extends { found: boolean }>(
  lookup: () => Promise<T>,
  lapsesAt: number,
  clock: { now: () => number; sleep: Sleep },
): Promise<T | { found: false }> {
  const deadline = lapsesAt * MS_PER_SECOND + GRACE_MS
  let lastError: ToolsError | undefined
  for (;;) {
    try {
      const outcome = await lookup()
      lastError = undefined
      if (outcome.found) return outcome
    } catch (error) {
      if (!(error instanceof ToolsError) || error.reason !== 'mirror_error') throw error
      lastError = error
    }
    if (clock.now() > deadline) break
    await clock.sleep(POLL_MS)
  }
  if (lastError) throw lastError
  return { found: false }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function withTransaction(
  error: unknown,
  transfer: { transactionId: string; amount?: bigint },
  prefix = '',
): ToolsError {
  const reason = error instanceof ToolsError ? error.reason : 'unexpected_error'
  const detail = error instanceof ToolsError ? error.detail : errorText(error)
  return new ToolsError(reason, `${prefix}${detail}`, { ...transfer, cause: error })
}

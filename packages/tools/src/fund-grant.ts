import {
  AccountId,
  Client,
  type PrivateKey,
  TokenId,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import {
  config,
  type GrantFunding,
  type GrantRequest,
  type TopicRead,
  toMirrorTxId,
} from '@probono/shared'
import { clockOf, type Sleep } from './clock.ts'
import {
  type Donation,
  givenSoFar,
  markDonation,
  readDonations,
  recordDonation,
  withDonationsLock,
} from './donations.ts'
import { ToolsError } from './errors.ts'
import { readUsdcBalance } from './grant-account.ts'
import { findRequest, fundingGap, type GrantReader } from './list-requests.ts'
import { type MandateRoom, mandateRoom } from './mandate.ts'
import { lookupPayment, type PaymentStatus } from './mirror.ts'
import { hashscanUrl } from './paid-call.ts'
import { PAYMENT_VALID_SECONDS } from './payer.ts'
import { type PostMessage, type Published, publish, type SubmitTransfer } from './publish.ts'

export type { SubmitTransfer } from './publish.ts'

import { checkNames, type Verification, type VerifyDeps, verifyRequest } from './verify-request.ts'

export const SUBMIT_ATTEMPTS = 3
export const CONFIRM_POLL_MS = 3_000
export const CONFIRM_GRACE_MS = 15_000
export const PENDING_GRACE_MS = 5 * 60_000

export type FundInput = {
  grantId: string
  amount?: bigint
  limit?: bigint
  reserve?: (amount: bigint) => void | Promise<void>
}

export type FundDeps = GrantReader &
  Omit<VerifyDeps, 'donations'> & {
    donor: { accountId: string; privateKey: PrivateKey }
    donorName: string
    readFeed: (fromSequence: number) => Promise<TopicRead>
    submit: SubmitTransfer
    post: PostMessage
    donationsPath: string
    sleep?: Sleep
  }

export type Funded = {
  grantId: string
  amount: bigint
  transactionId: string
  hashscanUrl: string
  verification: Verification
  funding: Published<GrantFunding>
}

type SignedTransfer = { bytes: Uint8Array; transactionId: string; lapsesAt: number }

type Prepared = { verification: Verification; amount: bigint; transfer: SignedTransfer }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectedCredit(gift: Pick<Donation, 'account' | 'amount'>) {
  return { payTo: gift.account, asset: config.usdc.tokenId, amount: gift.amount }
}

async function settleGift(gift: Donation, deps: FundDeps): Promise<boolean> {
  let status: PaymentStatus
  try {
    status = await lookupPayment(gift.transactionId, expectedCredit(gift), deps)
  } catch (error) {
    if (error instanceof ToolsError && error.reason === 'mirror_error') return false
    throw error
  }
  if (status.found) {
    await markDonation(
      deps.donationsPath,
      gift.transactionId,
      status.result === 'SUCCESS' ? 'confirmed' : 'failed',
    )
    return true
  }
  if (clockOf(deps).now() > gift.lapsesAt * 1_000 + PENDING_GRACE_MS) {
    await markDonation(deps.donationsPath, gift.transactionId, 'failed')
    return true
  }
  return false
}

async function settlePendingGifts(grantId: string, deps: FundDeps): Promise<void> {
  const pending = (await readDonations(deps.donationsPath)).filter(
    (gift) => gift.grantId === grantId && gift.status === 'pending',
  )
  for (const gift of pending) {
    if (!(await settleGift(gift, deps))) {
      throw new ToolsError(
        'funding_pending',
        `an earlier gift to ${grantId} has no definite answer from the Mirror Node yet; it counts as given until it does`,
        { transactionId: gift.transactionId },
      )
    }
  }
}

function assertPassed(verification: Verification): void {
  const failed = checkNames.filter((name) => !verification.checks[name].ok)
  if (!verification.passed || failed.length > 0) {
    const reasons = failed.map((name) => `${name}: ${verification.checks[name].reason}`)
    throw new ToolsError('verification_required', `checks failed: ${reasons.join('; ')}`)
  }
}

async function fundingRoom(request: GrantRequest, deps: FundDeps, donations: Donation[]) {
  if (clockOf(deps).now() > request.fundBy * 1_000) {
    throw new ToolsError('grant_not_open', `fundBy ${request.fundBy} has passed`)
  }
  const view = await deps.grant(request.grantId)
  const signerGap = fundingGap(request, view)
  if (signerGap === 0n) {
    throw new ToolsError(
      'grant_not_open',
      `the policy signer shows ${request.grantId} as ${view.state} with no gap for these terms`,
    )
  }
  const balance = await readUsdcBalance(request.account, deps)
  const budget = BigInt(request.budget)
  const ledgerGap = budget > balance ? budget - balance : 0n
  return {
    gap: signerGap < ledgerGap ? signerGap : ledgerGap,
    room: mandateRoom(deps.mandate, budget, givenSoFar(donations, request.grantId)),
  }
}

function smallest(first: bigint, ...others: bigint[]): bigint {
  let least = first
  for (const amount of others) {
    if (amount < least) least = amount
  }
  return least
}

function chooseAmount(input: FundInput, { gap, room }: { gap: bigint; room: MandateRoom }): bigint {
  const requested = input.amount
  if (gap <= 0n) throw new ToolsError('over_gap', 'the grant has no funding gap')
  if (requested !== undefined && requested > gap) {
    throw new ToolsError('over_gap', `${requested} is more than the funding gap of ${gap}`)
  }
  if (room.allowed <= 0n) {
    throw new ToolsError('mandate_exceeded', `the mandate allows nothing more: ${room.binding}`)
  }
  if (requested !== undefined && requested > room.allowed) {
    throw new ToolsError(
      'mandate_exceeded',
      `${requested} is more than ${room.binding} allows (${room.allowed})`,
    )
  }
  if (requested !== undefined) return requested
  return input.limit === undefined
    ? smallest(gap, room.allowed)
    : smallest(gap, room.allowed, input.limit)
}

async function signTransfer(
  request: GrantRequest,
  amount: bigint,
  deps: FundDeps,
): Promise<SignedTransfer> {
  const token = TokenId.fromString(config.usdc.tokenId)
  const donor = AccountId.fromString(deps.donor.accountId)
  const transactionId = TransactionId.generate(donor)
  const client = Client.forTestnet()
  try {
    const transfer = new TransferTransaction()
      .addTokenTransfer(token, donor, -amount)
      .addTokenTransfer(token, AccountId.fromString(request.account), amount)
      .setTransactionId(transactionId)
      .setTransactionMemo(request.grantId)
      .setTransactionValidDuration(PAYMENT_VALID_SECONDS)
      .freezeWith(client)
    const signed = await transfer.sign(deps.donor.privateKey)
    const validStart = transactionId.validStart
    if (!validStart) throw new ToolsError('unexpected_error', 'the transfer has no valid start')
    return {
      bytes: signed.toBytes(),
      transactionId: toMirrorTxId(transactionId.toString()),
      lapsesAt: Number(validStart.seconds.toString()) + PAYMENT_VALID_SECONDS + 1,
    }
  } finally {
    client.close()
  }
}

async function prepare(input: FundInput, deps: FundDeps): Promise<Prepared> {
  const entry = await findRequest(input.grantId, deps.readFeed)
  return withDonationsLock(deps.donationsPath, async () => {
    await settlePendingGifts(input.grantId, deps)
    const donations = await readDonations(deps.donationsPath)
    const verification = await verifyRequest(
      { sequenceNumber: entry.sequenceNumber, payer: entry.payer, request: entry.message },
      { ...deps, donations },
    )
    assertPassed(verification)
    const amount = chooseAmount(input, await fundingRoom(entry.message, deps, donations))
    await input.reserve?.(amount)
    const transfer = await signTransfer(entry.message, amount, deps)
    await recordDonation(deps.donationsPath, {
      grantId: input.grantId,
      account: entry.message.account,
      transactionId: transfer.transactionId,
      amount,
      lapsesAt: transfer.lapsesAt,
    })
    return { verification, amount, transfer }
  })
}

async function submitWithRetries(transfer: SignedTransfer, deps: FundDeps): Promise<unknown> {
  const { sleep } = clockOf(deps)
  let lastError: unknown
  for (let attempt = 1; attempt <= SUBMIT_ATTEMPTS; attempt += 1) {
    try {
      await deps.submit(transfer.bytes)
      return undefined
    } catch (error) {
      if (error instanceof Error && error.message.includes('DUPLICATE_TRANSACTION'))
        return undefined
      lastError = error
      if (error instanceof ToolsError && error.reason === 'funding_failed') return lastError
      if (attempt < SUBMIT_ATTEMPTS) await sleep(CONFIRM_POLL_MS * attempt)
    }
  }
  return lastError
}

async function confirm(transfer: SignedTransfer, amount: bigint, account: string, deps: FundDeps) {
  const { now, sleep } = clockOf(deps)
  const deadline = transfer.lapsesAt * 1_000 + CONFIRM_GRACE_MS
  let lastError: ToolsError | undefined
  for (;;) {
    try {
      const status = await lookupPayment(
        transfer.transactionId,
        expectedCredit({ account, amount }),
        deps,
      )
      lastError = undefined
      if (status.found) return status
    } catch (error) {
      if (!(error instanceof ToolsError) || error.reason !== 'mirror_error') throw error
      lastError = error
    }
    if (now() > deadline) break
    await sleep(CONFIRM_POLL_MS)
  }
  if (lastError) throw lastError
  return { found: false } as const
}

function marked(deps: FundDeps, transactionId: string, status: 'confirmed' | 'failed') {
  return withDonationsLock(deps.donationsPath, () =>
    markDonation(deps.donationsPath, transactionId, status),
  )
}

async function settleTransfer(prepared: Prepared, deps: FundDeps): Promise<void> {
  const { transfer, amount, verification } = prepared
  const submitError = await submitWithRetries(transfer, deps)
  const status = await confirm(transfer, amount, verification.request.account, deps)
  if (status.found && status.result === 'SUCCESS') {
    await marked(deps, transfer.transactionId, 'confirmed')
    return
  }
  if (status.found) {
    await marked(deps, transfer.transactionId, 'failed')
    throw new ToolsError('funding_failed', `the transfer reached consensus as ${status.result}`)
  }
  const note = submitError === undefined ? '' : `; last submit error: ${errorText(submitError)}`
  throw new ToolsError(
    'funding_unconfirmed',
    `the Mirror Node does not show the transfer yet; it stays pending and counts as given until the Mirror Node answers${note}`,
    { cause: submitError },
  )
}

function withTransaction(
  error: unknown,
  transfer: { transactionId: string; amount: bigint },
  prefix = '',
): ToolsError {
  const reason = error instanceof ToolsError ? error.reason : 'unexpected_error'
  const detail = error instanceof ToolsError ? error.detail : errorText(error)
  return new ToolsError(reason, `${prefix}${detail}`, { ...transfer, cause: error })
}

function fundingMessage(prepared: Prepared, deps: FundDeps): GrantFunding {
  const { checks, request } = prepared.verification
  return {
    v: 1,
    type: 'grant.funding',
    grantId: request.grantId,
    donor: deps.donorName,
    amount: prepared.amount.toString(),
    txId: prepared.transfer.transactionId,
    checks: {
      labName: checks.labName.ok,
      accountKey: checks.accountKey.ok,
      providers: checks.providers.ok,
      budget: checks.budget.ok,
      mandate: checks.mandate.ok,
    },
  }
}

export async function fundGrant(input: FundInput, deps: FundDeps): Promise<Funded> {
  if (input.amount !== undefined && input.amount <= 0n) {
    throw new ToolsError('request_invalid', 'the amount must be positive')
  }
  if (input.limit !== undefined && input.limit <= 0n) {
    throw new ToolsError('over_max_amount', 'the most this call may give is zero')
  }
  if (input.amount !== undefined && input.limit !== undefined && input.amount > input.limit) {
    throw new ToolsError(
      'over_max_amount',
      `${input.amount} is more than the most this call may give (${input.limit})`,
    )
  }
  const prepared = await prepare(input, deps)
  const { transactionId } = prepared.transfer
  const transfer = { transactionId, amount: prepared.amount }
  try {
    await settleTransfer(prepared, deps)
  } catch (error) {
    throw withTransaction(error, transfer)
  }
  let funding: Published<GrantFunding>
  try {
    funding = await publish(fundingMessage(prepared, deps), deps.post)
  } catch (error) {
    throw withTransaction(error, transfer, 'the money moved, but ')
  }
  return {
    grantId: input.grantId,
    amount: prepared.amount,
    transactionId,
    hashscanUrl: hashscanUrl(transactionId),
    verification: prepared.verification,
    funding,
  }
}

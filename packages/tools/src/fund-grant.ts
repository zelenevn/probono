import {
  AccountId,
  Client,
  type PrivateKey,
  TokenId,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config, type GrantFunding, toMirrorTxId } from '@probono/shared'
import { givenSoFar, markDonation, readDonations, recordDonation } from './donations.ts'
import { ToolsError } from './errors.ts'
import { readUsdcBalance } from './grant-account.ts'
import { fundingGap, type GrantReader } from './list-requests.ts'
import { type Mandate, type MandateRoom, mandateRoom } from './mandate.ts'
import { lookupPayment, type MirrorOptions, type PaymentStatus } from './mirror.ts'
import { hashscanUrl } from './paid-call.ts'
import { PAYMENT_VALID_SECONDS } from './payer.ts'
import { type PostMessage, type Published, publish } from './publish.ts'
import { checkNames, type Verification } from './verify-request.ts'

export const VERIFICATION_FRESH_MS = 5 * 60_000
export const SUBMIT_ATTEMPTS = 3
export const CONFIRM_POLL_MS = 3_000
export const CONFIRM_GRACE_MS = 15_000

export type SubmitTransfer = (signedBytes: Uint8Array) => Promise<void>

export type FundDeps = MirrorOptions &
  GrantReader & {
    donor: { accountId: string; privateKey: PrivateKey }
    donorName: string
    submit: SubmitTransfer
    post: PostMessage
    donationsPath: string
    mandate: Mandate
    now?: () => number
    sleep?: (ms: number) => Promise<void>
  }

export type Funded = {
  grantId: string
  amount: bigint
  transactionId: string
  hashscanUrl: string
  funding: Published<GrantFunding>
}

type SignedTransfer = { bytes: Uint8Array; transactionId: string; validUntilMs: number }

type Room = { gap: bigint; room: MandateRoom }

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

function refuse(reason: 'verification_required' | 'grant_not_open', detail: string): never {
  throw new ToolsError(reason, detail)
}

function assertVerified(verification: Verification, nowMs: number): void {
  const failed = checkNames.filter((name) => !verification.checks[name]?.ok)
  if (!verification.passed || failed.length > 0) {
    refuse('verification_required', `checks not passed: ${failed.join(', ') || 'passed is false'}`)
  }
  if (nowMs - verification.checkedAt > VERIFICATION_FRESH_MS) {
    refuse('verification_required', 'the verification is more than five minutes old')
  }
}

async function fundingRoom(verification: Verification, deps: FundDeps, nowMs: number) {
  const { request } = verification
  if (nowMs > request.fundBy * 1_000) {
    refuse('grant_not_open', `fundBy ${request.fundBy} has passed`)
  }
  const view = await deps.grant(request.grantId)
  const signerGap = fundingGap(request, view)
  if (signerGap === 0n) {
    refuse(
      'grant_not_open',
      `the policy signer shows ${request.grantId} as ${view.state} with no gap for these terms`,
    )
  }
  const balance = await readUsdcBalance(request.account, deps)
  const budget = BigInt(request.budget)
  const ledgerGap = budget > balance ? budget - balance : 0n
  const donations = await readDonations(deps.donationsPath)
  return {
    gap: signerGap < ledgerGap ? signerGap : ledgerGap,
    room: mandateRoom(deps.mandate, budget, givenSoFar(donations, request.grantId)),
  }
}

function chooseAmount(requested: bigint | undefined, { gap, room }: Room): bigint {
  if (requested !== undefined && requested <= 0n) {
    throw new ToolsError('request_invalid', 'the amount must be positive')
  }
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
  return requested ?? (gap < room.allowed ? gap : room.allowed)
}

async function signTransfer(
  verification: Verification,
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
      .addTokenTransfer(token, AccountId.fromString(verification.request.account), amount)
      .setTransactionId(transactionId)
      .setTransactionMemo(verification.grantId)
      .setTransactionValidDuration(PAYMENT_VALID_SECONDS)
      .freezeWith(client)
    const signed = await transfer.sign(deps.donor.privateKey)
    const validStart = transactionId.validStart?.toDate().getTime() ?? Date.now()
    return {
      bytes: signed.toBytes(),
      transactionId: toMirrorTxId(transactionId.toString()),
      validUntilMs: validStart + PAYMENT_VALID_SECONDS * 1_000,
    }
  } finally {
    client.close()
  }
}

async function submitWithRetries(transfer: SignedTransfer, deps: FundDeps): Promise<void> {
  const sleep = deps.sleep ?? defaultSleep
  for (let attempt = 1; attempt <= SUBMIT_ATTEMPTS; attempt += 1) {
    try {
      await deps.submit(transfer.bytes)
      return
    } catch (error) {
      if (error instanceof ToolsError && error.reason === 'funding_failed') throw error
      if (error instanceof Error && error.message.includes('DUPLICATE_TRANSACTION')) return
      if (attempt < SUBMIT_ATTEMPTS) await sleep(CONFIRM_POLL_MS * attempt)
    }
  }
}

async function confirm(
  transfer: SignedTransfer,
  verification: Verification,
  amount: bigint,
  deps: FundDeps,
): Promise<PaymentStatus> {
  const sleep = deps.sleep ?? defaultSleep
  const now = deps.now ?? Date.now
  const deadline = transfer.validUntilMs + CONFIRM_GRACE_MS
  const polls = Math.ceil((PAYMENT_VALID_SECONDS * 1_000 + CONFIRM_GRACE_MS) / CONFIRM_POLL_MS)
  const expected = { payTo: verification.request.account, asset: config.usdc.tokenId, amount }
  let lastError: ToolsError | undefined
  for (let poll = 0; poll < polls; poll += 1) {
    try {
      const status = await lookupPayment(transfer.transactionId, expected, deps)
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
  return { found: false }
}

function fundingMessage(
  verification: Verification,
  amount: bigint,
  transactionId: string,
  donorName: string,
): GrantFunding {
  const { checks } = verification
  return {
    v: 1,
    type: 'grant.funding',
    grantId: verification.grantId,
    donor: donorName,
    amount: amount.toString(),
    txId: transactionId,
    checks: {
      labName: checks.labName.ok,
      accountKey: checks.accountKey.ok,
      providers: checks.providers.ok,
      budget: checks.budget.ok,
      mandate: checks.mandate.ok,
    },
  }
}

async function settleTransfer(
  transfer: SignedTransfer,
  verification: Verification,
  amount: bigint,
  deps: FundDeps,
): Promise<void> {
  await submitWithRetries(transfer, deps)
  const status = await confirm(transfer, verification, amount, deps)
  if (status.found && status.result === 'SUCCESS') {
    await markDonation(deps.donationsPath, transfer.transactionId, 'confirmed')
    return
  }
  await markDonation(deps.donationsPath, transfer.transactionId, 'failed')
  const outcome = status.found ? `reached consensus as ${status.result}` : 'never reached consensus'
  throw new ToolsError('funding_failed', `the transfer ${outcome}`)
}

function withTransaction(error: unknown, transactionId: string, prefix = ''): ToolsError {
  if (error instanceof ToolsError) {
    return new ToolsError(error.reason, `${prefix}${error.detail}`, { transactionId, cause: error })
  }
  const detail = error instanceof Error ? error.message : String(error)
  return new ToolsError('unexpected_error', `${prefix}${detail}`, { transactionId, cause: error })
}

export async function fundGrant(
  verification: Verification,
  deps: FundDeps,
  options: { amount?: bigint } = {},
): Promise<Funded> {
  const now = deps.now ?? Date.now
  assertVerified(verification, now())
  const amount = chooseAmount(options.amount, await fundingRoom(verification, deps, now()))
  const transfer = await signTransfer(verification, amount, deps)
  const { transactionId } = transfer
  await recordDonation(deps.donationsPath, { grantId: verification.grantId, transactionId, amount })
  try {
    await settleTransfer(transfer, verification, amount, deps)
  } catch (error) {
    if (error instanceof ToolsError && error.reason === 'funding_failed') {
      await markDonation(deps.donationsPath, transactionId, 'failed')
    }
    throw withTransaction(error, transactionId)
  }
  let funding: Published<GrantFunding>
  try {
    const message = fundingMessage(verification, amount, transactionId, deps.donorName)
    funding = await publish(message, deps.post)
  } catch (error) {
    throw withTransaction(error, transactionId, 'the money moved, but ')
  }
  return {
    grantId: verification.grantId,
    amount,
    transactionId,
    hashscanUrl: hashscanUrl(transactionId),
    funding,
  }
}

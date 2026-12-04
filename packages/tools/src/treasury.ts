import { randomBytes } from 'node:crypto'
import {
  AccountId,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  type PrivateKey,
  TransactionId,
} from '@hiero-ledger/sdk'
import {
  type TopicMessage,
  type TopicRead,
  type TreasuryDecision,
  type TreasurySwap,
  toMirrorTxId,
} from '@probono/shared'
import { clockOf, type Sleep } from './clock.ts'
import { ToolsError } from './errors.ts'
import { readUsdcBalance } from './grant-account.ts'
import type { MirrorOptions } from './mirror.ts'
import { hashscanUrl } from './paid-call.ts'
import { type PostMessage, type Published, publish, type SubmitTransfer } from './publish.ts'
import {
  type AccountState,
  encodeSwap,
  ledgerSwappedSince,
  lookupSwap,
  quoteHbarIn,
  quoteUsdcOut,
  readAccountState,
  readExchangeRate,
  SWAP_DEADLINE_SECONDS,
  SWAP_GAS,
  type SwapOutcome,
  saucerswap,
} from './saucerswap.ts'
import {
  type ConfirmedSwap,
  markPublished,
  readSwaps,
  recordSwap,
  type SwapEntry,
  settleSwap,
  withSwapsLock,
} from './swap-record.ts'
import {
  decideSwap,
  deviationBps,
  type FundableRequest,
  formatHbar,
  inputsHash,
  isSwap,
  larger,
  MAX_REASON_CHARS,
  minimumOut,
  type Proposal,
  policyHash,
  type ReferenceRate,
  referenceOut,
  type SwapAction,
  swapActions,
  TINYBAR_PER_HBAR,
  type TreasuryInputs,
  type TreasuryPolicy,
  usdcNeeded,
  type Verdict,
} from './treasury-policy.ts'

export type { Proposal } from './treasury-policy.ts'

export const DAY_SECONDS = 86_400
export const SWAP_SUBMIT_ATTEMPTS = 3
export const SWAP_POLL_MS = 3_000
export const SWAP_GRACE_MS = 15_000
export const SWAP_PENDING_GRACE_MS = 5 * 60_000

export type TreasuryLedger = {
  quoteUsdcOut(tinybarIn: bigint): Promise<bigint>
  quoteHbarIn(usdcOut: bigint): Promise<bigint>
  exchangeRate(): Promise<ReferenceRate>
  account(accountId: string): Promise<AccountState>
  usdcBalance(accountId: string): Promise<bigint>
  swappedSince(accountId: string, sinceSeconds: number): Promise<bigint>
  lookupSwap(transactionId: string, accountId: string, minOut: bigint): Promise<SwapOutcome>
}

export function mirrorLedger(options: MirrorOptions = {}): TreasuryLedger {
  return {
    quoteUsdcOut: (tinybarIn) => quoteUsdcOut(tinybarIn, options),
    quoteHbarIn: (usdcOut) => quoteHbarIn(usdcOut, options),
    exchangeRate: () => readExchangeRate(options),
    account: (accountId) => readAccountState(accountId, options),
    usdcBalance: (accountId) => readUsdcBalance(accountId, options),
    swappedSince: (accountId, since) => ledgerSwappedSince(accountId, since, options),
    lookupSwap: (transactionId, accountId, minOut) =>
      lookupSwap(transactionId, accountId, minOut, options),
  }
}

export type TreasuryDeps = {
  donor: { accountId: string; privateKey: PrivateKey }
  donorName: string
  policy: TreasuryPolicy
  fundable: (nowSeconds: number) => Promise<FundableRequest[]>
  ledger: TreasuryLedger
  readFeed: (fromSequence: number) => Promise<TopicRead>
  post: PostMessage
  submit: SubmitTransfer
  swapsPath: string
  now?: () => number
  sleep?: Sleep
}

export type SwappedToday = { ledger: bigint; published: bigint; pending: bigint; counted: bigint }

export type TreasuryQuote = {
  inputs: TreasuryInputs
  usdcNeeded: bigint
  hbarForNeed: bigint | null
  referenceUsdcOut: bigint
  deviationBps: bigint
  swapped: SwappedToday
  pendingSwaps: SwapEntry[]
}

export type Proposed = {
  decisionId: string
  verdict: Verdict
  inputs: TreasuryInputs
  decision: Published<TreasuryDecision>
}

export type Executed = {
  decisionId: string
  transactionId: string
  hashscanUrl: string
  hbarIn: bigint
  usdcOut: bigint
  minOut: bigint
  swap: Published<TreasurySwap>
}

export type ExecuteInput = {
  decisionId: string
  reserve?: (tinybar: bigint) => void | Promise<void>
}

function nowSeconds(deps: Pick<TreasuryDeps, 'now'>): number {
  return Math.floor(clockOf(deps).now() / 1_000)
}

type FeedEntry<M> = TopicMessage & { message: M }

function decisionsOn(feed: TopicRead): FeedEntry<TreasuryDecision>[] {
  return feed.messages.filter(
    (entry): entry is FeedEntry<TreasuryDecision> => entry.message.type === 'treasury.decision',
  )
}

function swapsOn(feed: TopicRead): FeedEntry<TreasurySwap>[] {
  return feed.messages.filter(
    (entry): entry is FeedEntry<TreasurySwap> => entry.message.type === 'treasury.swap',
  )
}

function consensusSeconds(entry: TopicMessage): number {
  return Number(entry.consensusTimestamp.split('.')[0])
}

export async function swappedToday(deps: TreasuryDeps, feed?: TopicRead): Promise<SwappedToday> {
  const since = nowSeconds(deps) - DAY_SECONDS
  const donor = deps.donor.accountId
  const ledger = await deps.ledger.swappedSince(donor, since)
  const read = feed ?? (await deps.readFeed(1))
  const published = swapsOn(read)
    .filter((entry) => entry.payer === donor && consensusSeconds(entry) >= since)
    .reduce((total, entry) => total + BigInt(entry.message.hbarIn), 0n)
  const pending = (await readSwaps(deps.swapsPath))
    .filter((swap) => swap.status === 'pending')
    .reduce((total, swap) => total + swap.hbarIn, 0n)
  return { ledger, published, pending, counted: larger(ledger, published) + pending }
}

async function gather(amount: bigint | null, deps: TreasuryDeps): Promise<TreasuryQuote> {
  const donor = deps.donor.accountId
  const [account, usdcBalance, requests, reference] = await Promise.all([
    deps.ledger.account(donor),
    deps.ledger.usdcBalance(donor),
    deps.fundable(nowSeconds(deps)),
    deps.ledger.exchangeRate(),
  ])
  const needed = usdcNeeded({ requests, usdcBalance })
  const hbarForNeed = needed > 0n ? await deps.ledger.quoteHbarIn(needed) : null
  const hbarIn = amount !== null && amount > 0n ? amount : (hbarForNeed ?? TINYBAR_PER_HBAR)
  const usdcOut = await deps.ledger.quoteUsdcOut(hbarIn)
  const quote = { hbarIn, usdcOut, at: nowSeconds(deps) }
  const swapped = await swappedToday(deps)
  const inputs: TreasuryInputs = {
    now: nowSeconds(deps),
    hbarBalance: account.tinybar,
    usdcBalance,
    requests,
    quote,
    reference,
    swapped24h: swapped.counted,
  }
  return {
    inputs,
    usdcNeeded: needed,
    hbarForNeed,
    referenceUsdcOut: referenceOut(hbarIn, reference),
    deviationBps: deviationBps(quote, reference),
    swapped,
    pendingSwaps: (await readSwaps(deps.swapsPath)).filter((swap) => swap.status === 'pending'),
  }
}

export async function treasuryQuote(
  deps: TreasuryDeps,
  amount: bigint | null = null,
): Promise<TreasuryQuote> {
  if (amount !== null && amount <= 0n) {
    throw new ToolsError('request_invalid', 'the amount to quote must be above 0')
  }
  return gather(amount, deps)
}

function newDecisionId(): string {
  return `swap-${randomBytes(8).toString('hex')}`
}

function checkProposalInput(proposal: Proposal): Proposal {
  if (!(swapActions as readonly string[]).includes(proposal.action)) {
    throw new ToolsError('request_invalid', `the action must be one of ${swapActions.join(', ')}`)
  }
  if (proposal.amount < 0n) throw new ToolsError('request_invalid', 'the amount cannot be negative')
  const reason = proposal.reason.trim()
  if (reason.length === 0 || reason.length > MAX_REASON_CHARS) {
    throw new ToolsError(
      'request_invalid',
      `the reason must be 1 to ${MAX_REASON_CHARS} characters`,
    )
  }
  return { ...proposal, reason }
}

export function decisionMessage(
  decisionId: string,
  proposal: Proposal,
  inputs: TreasuryInputs,
  verdict: Verdict,
  deps: Pick<TreasuryDeps, 'donorName' | 'policy'>,
): TreasuryDecision {
  return {
    v: 1,
    type: 'treasury.decision',
    decisionId,
    donor: deps.donorName,
    policyHash: policyHash(deps.policy),
    inputsHash: inputsHash(inputs),
    quote: {
      hbarIn: inputs.quote.hbarIn.toString(),
      usdcOut: inputs.quote.usdcOut.toString(),
      at: inputs.quote.at,
    },
    slippageLimit: deps.policy.maxSlippageBps,
    action: proposal.action,
    amount: proposal.amount.toString(),
    reason: proposal.reason,
    verdict: verdict.verdict,
    ...(verdict.verdict === 'rejected' ? { failedRule: verdict.failedRule } : {}),
  }
}

export async function proposeSwap(proposal: Proposal, deps: TreasuryDeps): Promise<Proposed> {
  const checked = checkProposalInput(proposal)
  const gathered = await gather(isSwap(checked.action) ? checked.amount : null, deps)
  const verdict = decideSwap(checked, gathered.inputs, deps.policy)
  const decisionId = newDecisionId()
  const message = decisionMessage(decisionId, checked, gathered.inputs, verdict, deps)
  const decision = await publish(message, deps.post)
  return { decisionId, verdict, inputs: gathered.inputs, decision }
}

type Signed = { bytes: Uint8Array; transactionId: string; lapsesAt: number }

type NewEntry = Pick<SwapEntry, 'decisionId' | 'transactionId' | 'hbarIn' | 'minOut'>

async function signSwap(
  amount: bigint,
  minOut: bigint,
  recipient: string,
  deps: TreasuryDeps,
): Promise<Signed> {
  const donor = AccountId.fromString(deps.donor.accountId)
  const transactionId = TransactionId.generate(donor)
  const deadline = BigInt(nowSeconds(deps) + SWAP_DEADLINE_SECONDS)
  const client = Client.forTestnet()
  try {
    const transaction = new ContractExecuteTransaction()
      .setContractId(ContractId.fromString(saucerswap.router))
      .setGas(SWAP_GAS)
      .setPayableAmount(Hbar.fromTinybars(amount.toString()))
      .setFunctionParameters(Buffer.from(encodeSwap(minOut, recipient, deadline).slice(2), 'hex'))
      .setTransactionId(transactionId)
      .setTransactionValidDuration(SWAP_DEADLINE_SECONDS)
      .freezeWith(client)
    const signed = await transaction.sign(deps.donor.privateKey)
    const validStart = transactionId.validStart
    if (!validStart) throw new ToolsError('unexpected_error', 'the swap has no valid start')
    return {
      bytes: signed.toBytes(),
      transactionId: toMirrorTxId(transactionId.toString()),
      lapsesAt: Number(validStart.seconds.toString()) + SWAP_DEADLINE_SECONDS + 1,
    }
  } finally {
    client.close()
  }
}

function swapMessage(entry: NewEntry, usdcOut: bigint): TreasurySwap {
  return {
    v: 1,
    type: 'treasury.swap',
    decisionId: entry.decisionId,
    hbarIn: entry.hbarIn.toString(),
    usdcOut: usdcOut.toString(),
    minOut: entry.minOut.toString(),
    txId: entry.transactionId,
  }
}

async function settlePending(deps: TreasuryDeps): Promise<void> {
  const pending = (await readSwaps(deps.swapsPath)).filter((swap) => swap.status === 'pending')
  for (const swap of pending) {
    let outcome: SwapOutcome
    try {
      outcome = await deps.ledger.lookupSwap(swap.transactionId, deps.donor.accountId, swap.minOut)
    } catch (error) {
      if (error instanceof ToolsError && error.reason === 'mirror_error') continue
      throw error
    }
    if (outcome.found && outcome.result === 'SUCCESS') {
      await settleSwap(deps.swapsPath, swap.transactionId, {
        status: 'confirmed',
        usdcOut: outcome.usdcOut,
      })
    } else if (outcome.found) {
      await settleSwap(deps.swapsPath, swap.transactionId, { status: 'failed' })
    } else if (clockOf(deps).now() > swap.lapsesAt * 1_000 + SWAP_PENDING_GRACE_MS) {
      await settleSwap(deps.swapsPath, swap.transactionId, { status: 'failed' })
    }
  }
}

async function publishEarlier(swap: ConfirmedSwap, deps: TreasuryDeps): Promise<void> {
  try {
    await publish(swapMessage(swap, swap.usdcOut), deps.post)
  } catch (error) {
    if (!(error instanceof ToolsError && error.reason === 'post_failed')) throw error
    throw new ToolsError(
      'swap_unpublished',
      `the treasury.swap message of an earlier swap could not be published (${error.detail}); no new swap until it is`,
      { transactionId: swap.transactionId, cause: error },
    )
  }
}

async function publishUnpublished(deps: TreasuryDeps, feed: TopicRead): Promise<void> {
  const onFeed = new Set(
    swapsOn(feed)
      .filter((entry) => entry.payer === deps.donor.accountId)
      .map((entry) => entry.message.txId),
  )
  const waiting = (await readSwaps(deps.swapsPath)).filter(
    (swap) => swap.status === 'confirmed' && !swap.published,
  )
  for (const swap of waiting) {
    if (swap.status !== 'confirmed') continue
    if (!onFeed.has(swap.transactionId)) await publishEarlier(swap, deps)
    await markPublished(deps.swapsPath, swap.transactionId)
  }
}

function findDecision(decisionId: string, feed: TopicRead, donor: string): TreasuryDecision {
  const all = decisionsOn(feed).filter((entry) => entry.message.decisionId === decisionId)
  if (all.length === 0) {
    throw new ToolsError(
      'decision_unknown',
      `no treasury.decision ${decisionId} on the request feed`,
    )
  }
  const ours = all.find((entry) => entry.payer === donor)
  if (!ours) {
    throw new ToolsError(
      'decision_not_ours',
      `${decisionId} was published by ${all[0]?.payer}, not by this donor (${donor})`,
    )
  }
  return ours.message
}

function assertExecutable(decision: TreasuryDecision, deps: TreasuryDeps): void {
  const id = decision.decisionId
  if (decision.verdict !== 'approved') {
    throw new ToolsError(
      'decision_rejected',
      `${id} was rejected by the ${decision.failedRule} rule`,
    )
  }
  if (!isSwap(decision.action as SwapAction)) {
    throw new ToolsError(
      'decision_not_a_swap',
      `${id} decided to ${decision.action}; nothing to swap`,
    )
  }
  if (decision.quote.hbarIn !== decision.amount) {
    throw new ToolsError('decision_rejected', `${id} quotes another amount than it approves`)
  }
  if (decision.policyHash !== policyHash(deps.policy)) {
    throw new ToolsError('policy_changed', `${id} was decided under another treasury policy`)
  }
  const age = nowSeconds(deps) - decision.quote.at
  if (age > deps.policy.maxQuoteAgeSeconds) {
    throw new ToolsError(
      'decision_stale',
      `the quote of ${id} is ${age} s old; the limit is ${deps.policy.maxQuoteAgeSeconds} s`,
    )
  }
}

function assertNotExecuted(
  decisionId: string,
  feed: TopicRead,
  deps: TreasuryDeps,
  swaps: SwapEntry[],
): void {
  const recorded = swaps.find((swap) => swap.decisionId === decisionId)
  const published = swapsOn(feed).some(
    (entry) => entry.payer === deps.donor.accountId && entry.message.decisionId === decisionId,
  )
  if (recorded || published) {
    throw new ToolsError('decision_executed', `${decisionId} has already been executed`, {
      transactionId: recorded?.transactionId,
    })
  }
}

async function assertLimits(
  amount: bigint,
  account: AccountState,
  deps: TreasuryDeps,
  feed: TopicRead,
): Promise<void> {
  const { policy } = deps
  if (amount > policy.maxSwap) {
    throw new ToolsError(
      'swap_limit_exceeded',
      `${formatHbar(amount)} HBAR is more than the largest single swap`,
    )
  }
  const swapped = await swappedToday(deps, feed)
  if (swapped.counted + amount > policy.maxDaily) {
    throw new ToolsError(
      'swap_limit_exceeded',
      `${formatHbar(swapped.counted)} HBAR swapped in the last 24 hours leaves no room for ${formatHbar(amount)} HBAR`,
    )
  }
  if (account.tinybar - amount < policy.minReserve) {
    throw new ToolsError(
      'swap_limit_exceeded',
      `the donor holds ${formatHbar(account.tinybar)} HBAR; the swap would go below the reserve`,
    )
  }
}

async function prepareSwap(input: ExecuteInput, deps: TreasuryDeps) {
  const feed = await deps.readFeed(1)
  const decision = findDecision(input.decisionId, feed, deps.donor.accountId)
  return withSwapsLock(deps.swapsPath, async () => {
    await settlePending(deps)
    await publishUnpublished(deps, feed)
    const swaps = await readSwaps(deps.swapsPath)
    assertNotExecuted(decision.decisionId, feed, deps, swaps)
    assertExecutable(decision, deps)
    const pending = swaps.find((swap) => swap.status === 'pending')
    if (pending) {
      throw new ToolsError(
        'swap_pending',
        'an earlier swap has no definite answer from the Mirror Node yet; it counts as swapped until it does',
        { transactionId: pending.transactionId },
      )
    }
    const amount = BigInt(decision.amount)
    const account = await deps.ledger.account(deps.donor.accountId)
    await assertLimits(amount, account, deps, feed)
    const minOut = minimumOut(BigInt(decision.quote.usdcOut), decision.slippageLimit)
    await input.reserve?.(amount)
    const signed = await signSwap(amount, minOut, account.evmAddress, deps)
    const entry = {
      decisionId: decision.decisionId,
      transactionId: signed.transactionId,
      hbarIn: amount,
      minOut,
      lapsesAt: signed.lapsesAt,
    }
    await recordSwap(deps.swapsPath, entry)
    return { signed, entry }
  })
}

async function submit(signed: Signed, deps: TreasuryDeps): Promise<unknown> {
  const { sleep } = clockOf(deps)
  let lastError: unknown
  for (let attempt = 1; attempt <= SWAP_SUBMIT_ATTEMPTS; attempt += 1) {
    try {
      await deps.submit(signed.bytes)
      return undefined
    } catch (error) {
      if (error instanceof Error && error.message.includes('DUPLICATE_TRANSACTION'))
        return undefined
      lastError = error
      if (error instanceof ToolsError && error.reason === 'funding_failed') return lastError
      if (attempt < SWAP_SUBMIT_ATTEMPTS) await sleep(SWAP_POLL_MS * attempt)
    }
  }
  return lastError
}

async function confirm(signed: Signed, minOut: bigint, deps: TreasuryDeps): Promise<SwapOutcome> {
  const { now, sleep } = clockOf(deps)
  const deadline = signed.lapsesAt * 1_000 + SWAP_GRACE_MS
  let lastError: ToolsError | undefined
  for (;;) {
    try {
      const outcome = await deps.ledger.lookupSwap(
        signed.transactionId,
        deps.donor.accountId,
        minOut,
      )
      lastError = undefined
      if (outcome.found) return outcome
    } catch (error) {
      if (!(error instanceof ToolsError) || error.reason !== 'mirror_error') throw error
      lastError = error
    }
    if (now() > deadline) break
    await sleep(SWAP_POLL_MS)
  }
  if (lastError) throw lastError
  return { found: false }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function carrying(
  error: unknown,
  transactionId: string,
  amount: bigint | undefined,
  prefix = '',
): ToolsError {
  const reason = error instanceof ToolsError ? error.reason : 'unexpected_error'
  const detail = error instanceof ToolsError ? error.detail : errorText(error)
  return new ToolsError(reason, `${prefix}${detail}`, { transactionId, amount, cause: error })
}

function locked<T>(deps: TreasuryDeps, run: () => Promise<T>): Promise<T> {
  return withSwapsLock(deps.swapsPath, run)
}

async function settle(signed: Signed, entry: NewEntry, deps: TreasuryDeps): Promise<bigint> {
  const submitError = await submit(signed, deps)
  const outcome = await confirm(signed, entry.minOut, deps)
  const id = signed.transactionId
  if (outcome.found && outcome.result === 'SUCCESS') {
    const usdcOut = outcome.usdcOut
    await locked(deps, () => settleSwap(deps.swapsPath, id, { status: 'confirmed', usdcOut }))
    return usdcOut
  }
  if (outcome.found) {
    await locked(deps, () => settleSwap(deps.swapsPath, id, { status: 'failed' }))
    throw new ToolsError(
      'swap_failed',
      `the swap reached consensus as ${outcome.result}; nothing left the account but the network fee`,
    )
  }
  const note = submitError === undefined ? '' : `; last submit error: ${errorText(submitError)}`
  throw new ToolsError(
    'swap_unconfirmed',
    `the Mirror Node does not show the swap of ${formatHbar(entry.hbarIn)} HBAR yet; it stays pending and counts as swapped until the Mirror Node answers${note}`,
    { cause: submitError },
  )
}

export async function executeSwap(input: ExecuteInput, deps: TreasuryDeps): Promise<Executed> {
  const { signed, entry } = await prepareSwap(input, deps)
  let usdcOut: bigint
  try {
    usdcOut = await settle(signed, entry, deps)
  } catch (error) {
    const moved =
      error instanceof ToolsError && error.reason === 'swap_failed' ? undefined : entry.hbarIn
    throw carrying(error, signed.transactionId, moved)
  }
  const message = swapMessage(entry, usdcOut)
  let swap: Published<TreasurySwap>
  try {
    swap = await publish(message, deps.post)
    await locked(deps, () => markPublished(deps.swapsPath, signed.transactionId))
  } catch (error) {
    throw carrying(error, signed.transactionId, entry.hbarIn, 'the swap settled, but ')
  }
  return {
    decisionId: entry.decisionId,
    transactionId: signed.transactionId,
    hashscanUrl: hashscanUrl(signed.transactionId),
    hbarIn: entry.hbarIn,
    usdcOut,
    minOut: entry.minOut,
    swap,
  }
}

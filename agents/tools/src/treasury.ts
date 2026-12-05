import { randomBytes } from 'node:crypto'
import { ContractExecuteTransaction, ContractId, Hbar, type PrivateKey } from '@hiero-ledger/sdk'
import type { TopicMessage, TopicRead, TreasuryDecision, TreasurySwap } from '@probono/shared'
import { largest } from './amounts.ts'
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
  saucerswapTestnet,
} from './saucerswap.ts'
import {
  errorText,
  MS_PER_SECOND,
  pollLedger,
  type Signed,
  signOnce,
  submitWithRetries,
  withTransaction,
} from './settle-loop.ts'
import {
  type ConfirmedSwap,
  markPublished,
  readSwaps,
  recordSwap,
  type Settlement,
  type SwapEntry,
  settleSwap,
  withSwapsLock,
} from './swap-record.ts'
import {
  checkReason,
  decideSwap,
  deviationBps,
  type FundableRequest,
  formatHbar,
  inputsHash,
  isSwap,
  isSwapAction,
  minimumOut,
  type Proposal,
  policyHash,
  type ReferenceRate,
  referenceOut,
  swapActions,
  TINYBAR_PER_HBAR,
  type TreasuryInputs,
  type TreasuryPolicy,
  usdcNeeded,
  type Verdict,
} from './treasury-policy.ts'

export type { Proposal } from './treasury-policy.ts'

const DAY_SECONDS = 86_400
export const SWAP_PENDING_GRACE_MS = 5 * 60_000
export const DECISION_WAIT_MS = 20_000
export const DECISION_POLL_MS = 2_000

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
  quoteDeviationBps: bigint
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
  return Math.floor(clockOf(deps).now() / MS_PER_SECOND)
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

function pendingOf(swaps: SwapEntry[]): SwapEntry[] {
  return swaps.filter((swap) => swap.status === 'pending')
}

type Snapshot = { now: number; feed: TopicRead; swaps: SwapEntry[] }

async function swappedIn(deps: TreasuryDeps, snapshot: Snapshot): Promise<SwappedToday> {
  const since = snapshot.now - DAY_SECONDS
  const donor = deps.donor.accountId
  const ledger = await deps.ledger.swappedSince(donor, since)
  const published = swapsOn(snapshot.feed)
    .filter((entry) => entry.payer === donor && consensusSeconds(entry) >= since)
    .reduce((total, entry) => total + BigInt(entry.message.hbarIn), 0n)
  const pending = pendingOf(snapshot.swaps).reduce((total, swap) => total + swap.hbarIn, 0n)
  return { ledger, published, pending, counted: largest(ledger, published) + pending }
}

export async function swappedToday(deps: TreasuryDeps): Promise<SwappedToday> {
  const [feed, swaps] = await Promise.all([deps.readFeed(1), readSwaps(deps.swapsPath)])
  return swappedIn(deps, { now: nowSeconds(deps), feed, swaps })
}

async function gather(amount: bigint | null, deps: TreasuryDeps): Promise<TreasuryQuote> {
  const donor = deps.donor.accountId
  const now = nowSeconds(deps)
  const [account, usdcBalance, requests, reference, feed, swaps] = await Promise.all([
    deps.ledger.account(donor),
    deps.ledger.usdcBalance(donor),
    deps.fundable(now),
    deps.ledger.exchangeRate(),
    deps.readFeed(1),
    readSwaps(deps.swapsPath),
  ])
  const needed = usdcNeeded({ requests, usdcBalance })
  const hbarForNeed = needed > 0n ? await deps.ledger.quoteHbarIn(needed) : null
  const hbarIn = amount !== null && amount > 0n ? amount : (hbarForNeed ?? TINYBAR_PER_HBAR)
  const quote = { hbarIn, usdcOut: await deps.ledger.quoteUsdcOut(hbarIn), at: now }
  const swapped = await swappedIn(deps, { now, feed, swaps })
  const inputs: TreasuryInputs = {
    now,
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
    quoteDeviationBps: deviationBps(quote, reference),
    swapped,
    pendingSwaps: pendingOf(swaps),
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
  if (!isSwapAction(proposal.action)) {
    throw new ToolsError('request_invalid', `the action must be one of ${swapActions.join(', ')}`)
  }
  if (proposal.amount < 0n) throw new ToolsError('request_invalid', 'the amount cannot be negative')
  const reason = proposal.reason.trim()
  const problem = checkReason(reason)
  if (problem !== null) throw new ToolsError('request_invalid', problem)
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

type NewEntry = Pick<SwapEntry, 'decisionId' | 'transactionId' | 'hbarIn' | 'minOut'>

function signSwap(amount: bigint, minOut: bigint, recipient: string, deps: TreasuryDeps) {
  const deadline = BigInt(nowSeconds(deps) + SWAP_DEADLINE_SECONDS)
  const swap = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(saucerswapTestnet.router))
    .setGas(SWAP_GAS)
    .setPayableAmount(Hbar.fromTinybars(amount.toString()))
    .setFunctionParameters(Buffer.from(encodeSwap(minOut, recipient, deadline).slice(2), 'hex'))
  return signOnce(swap, deps.donor, SWAP_DEADLINE_SECONDS)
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

function settlementOf(outcome: SwapOutcome & { found: true }): Settlement {
  return outcome.result === 'SUCCESS'
    ? { status: 'confirmed', usdcOut: outcome.usdcOut }
    : { status: 'failed' }
}

async function settlePending(deps: TreasuryDeps): Promise<void> {
  for (const swap of pendingOf(await readSwaps(deps.swapsPath))) {
    let outcome: SwapOutcome
    try {
      outcome = await deps.ledger.lookupSwap(swap.transactionId, deps.donor.accountId, swap.minOut)
    } catch (error) {
      if (error instanceof ToolsError && error.reason === 'mirror_error') continue
      throw error
    }
    const lapsed = clockOf(deps).now() > swap.lapsesAt * MS_PER_SECOND + SWAP_PENDING_GRACE_MS
    if (outcome.found) await settleSwap(deps.swapsPath, swap.transactionId, settlementOf(outcome))
    else if (lapsed) await settleSwap(deps.swapsPath, swap.transactionId, { status: 'failed' })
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
    (swap): swap is ConfirmedSwap => swap.status === 'confirmed' && !swap.published,
  )
  for (const swap of waiting) {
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
  if (!isSwapAction(decision.action) || !isSwap(decision.action)) {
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
  snapshot: Snapshot,
): Promise<void> {
  const { policy } = deps
  if (amount > policy.maxSwap) {
    throw new ToolsError(
      'swap_limit_exceeded',
      `${formatHbar(amount)} HBAR is more than the largest single swap`,
    )
  }
  const swapped = await swappedIn(deps, snapshot)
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

async function feedWithDecision(decisionId: string, deps: TreasuryDeps): Promise<TopicRead> {
  const clock = clockOf(deps)
  const deadline = clock.now() + DECISION_WAIT_MS
  for (;;) {
    const feed = await deps.readFeed(1)
    const found = decisionsOn(feed).some((entry) => entry.message.decisionId === decisionId)
    if (found || clock.now() >= deadline) return feed
    await clock.sleep(DECISION_POLL_MS)
  }
}

async function prepareSwap(input: ExecuteInput, deps: TreasuryDeps) {
  const feed = await feedWithDecision(input.decisionId, deps)
  const decision = findDecision(input.decisionId, feed, deps.donor.accountId)
  return withSwapsLock(deps.swapsPath, async () => {
    await settlePending(deps)
    await publishUnpublished(deps, feed)
    const swaps = await readSwaps(deps.swapsPath)
    assertNotExecuted(decision.decisionId, feed, deps, swaps)
    assertExecutable(decision, deps)
    const [pending] = pendingOf(swaps)
    if (pending) {
      throw new ToolsError(
        'swap_pending',
        'an earlier swap has no definite answer from the Mirror Node yet; it counts as swapped until it does',
        { transactionId: pending.transactionId },
      )
    }
    const amount = BigInt(decision.amount)
    const account = await deps.ledger.account(deps.donor.accountId)
    await assertLimits(amount, account, deps, { now: nowSeconds(deps), feed, swaps })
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

async function settle(signed: Signed, entry: NewEntry, deps: TreasuryDeps): Promise<bigint> {
  const clock = clockOf(deps)
  const submitError = await submitWithRetries(signed.bytes, deps.submit, clock.sleep)
  const outcome = await pollLedger(
    () => deps.ledger.lookupSwap(signed.transactionId, deps.donor.accountId, entry.minOut),
    signed.lapsesAt,
    clock,
  )
  if (outcome.found) {
    const settlement = settlementOf(outcome)
    await withSwapsLock(deps.swapsPath, () =>
      settleSwap(deps.swapsPath, signed.transactionId, settlement),
    )
    if (settlement.status === 'confirmed') return settlement.usdcOut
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
  const { transactionId } = signed
  let usdcOut: bigint
  try {
    usdcOut = await settle(signed, entry, deps)
  } catch (error) {
    const refused = error instanceof ToolsError && error.reason === 'swap_failed'
    throw withTransaction(error, { transactionId, amount: refused ? undefined : entry.hbarIn })
  }
  let swap: Published<TreasurySwap>
  try {
    swap = await publish(swapMessage(entry, usdcOut), deps.post)
    await withSwapsLock(deps.swapsPath, () => markPublished(deps.swapsPath, transactionId))
  } catch (error) {
    throw withTransaction(error, { transactionId, amount: entry.hbarIn }, 'the swap settled, but ')
  }
  return {
    decisionId: entry.decisionId,
    transactionId,
    hashscanUrl: hashscanUrl(transactionId),
    hbarIn: entry.hbarIn,
    usdcOut,
    minOut: entry.minOut,
    swap,
  }
}

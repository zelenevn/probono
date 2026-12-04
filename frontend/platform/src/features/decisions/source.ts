import type { QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { env } from '../../integrations/env'
import { IndexerError } from '../../integrations/indexer'
import { probono } from '../../integrations/probono'
import { type Amount, formatAmount } from '../../shared/amount'
import { toMirrorTxId } from '../../shared/txid'
import { ensAccounts, mirrorGet, readTopic } from '../grants/source'
import { consensusToMs } from '../payments/model'
import { fetchDecision, fetchDecisions, type Decision as SampleDecision } from './api'
import {
  type DerivedDecision,
  type DonorReason,
  deriveDecisions,
  donorNamesToResolve,
  type LedgerSwap,
  ledgerSwap,
  minOutFloor,
  quotedRate,
  type SwapCheck,
  type SwapIgnoredReason,
  swapChecks,
} from './derive'
import { type Action, decodeTreasury } from './messages'

/**
 * The only module the decision page and the donor view's decision list read data through.
 *
 * Until T15's indexer is public (it may replace this module), decisions are derived live in the
 * browser from the request feed on HCS (treasury.decision and treasury.swap), donor names read
 * from ENS, and the swap transactions read from the Mirror Node. derive.ts holds the rules.
 *
 * With VITE_MOCKS=1 the sample decisions (fixtures, served by MSW) are listed after the live ones
 * and badged "Sample", so existing links such as /decisions/dec-0031 keep working.
 */

export class DecisionNotFoundError extends Error {}

export const isNotFound = (error: unknown) =>
  error instanceof DecisionNotFoundError || (error instanceof IndexerError && error.status === 404)

const HBAR_DECIMALS = 8
const USDC = probono.usdc
const hbar = (value: bigint | string): Amount => ({
  value: BigInt(value),
  decimals: HBAR_DECIMALS,
  symbol: 'HBAR',
})
const usdc = (value: bigint | string): Amount => ({
  value: BigInt(value),
  decimals: USDC.decimals,
  symbol: 'USDC',
})
const iso = (ms: number) => new Date(ms).toISOString()

/** Where a number on the page comes from: one HCS message. */
export type HcsRef = { label: string; topicId: string; sequence: number; at: string }

export type RuleResult = {
  rule: string
  result: 'pass' | 'fail'
  detail: string
  reason: string | null
}

/** The swap transaction as the Mirror Node reports it. */
export type LedgerState =
  | ({ state: 'found' } & Omit<LedgerSwap, 'usdcIn' | 'hbarOut'> & {
        at: string
        usdcIn: Amount
        hbarOut: Amount
      })
  | { state: 'missing' }
  | { state: 'unreadable'; error: string }
  /** Sample data: nothing to look up. */
  | { state: 'sample'; at: string }

export type DecisionSwap = {
  hbarIn: Amount
  usdcOut: Amount
  minOut: Amount
  txId: string
  /** The treasury.swap message, or null for a sample. */
  record: HcsRef | null
  ledger: LedgerState
}

export type DecisionView = {
  decisionId: string
  sample: boolean
  donor: string
  verification:
    | { state: 'verified'; donorAccount: string }
    | { state: 'unverified'; reason: string; donorAccount: string | null }
    | { state: 'sample' }
  /** The account that posted the decision. */
  postedBy: string | null
  proposedAt: string
  policyHash: string
  inputsHash: string
  grantId: string | null
  action: Action
  amount: Amount
  quote: {
    hbarIn: Amount
    usdcOut: Amount
    at: string
    /** USDC per HBAR implied by the quote. */
    rate: string | null
    venue: string | null
    /** Seconds between the quote and the decision record. */
    ageSec: number | null
  }
  slippageLimitBps: number
  /** The least USDC the slippage limit allows for the quoted output. */
  minOutFloor: Amount
  reason: string
  verdict: 'approved' | 'rejected'
  failedRule: string | null
  /** Per-rule results, when the record carries them (samples only so far). */
  rules: RuleResult[]
  record: HcsRef
  swap: DecisionSwap | null
  /** Discrepancies a judge should see: swaps ignored, ledger mismatches. */
  notes: string[]
}

export type DecisionList = {
  /** Verified live decisions newest first, then samples (VITE_MOCKS=1 only). */
  decisions: DecisionView[]
  unverified: DecisionView[]
  /** Messages on the feed that are not JSON, not a Probono type, or fail a treasury schema. */
  invalid: number
  /** Grant and receipt messages on the feed, skipped here. */
  other: number
  duplicates: number
  /** Swaps ignored because they name no known decision. */
  orphanSwaps: number
  /** Set when live data could not be read but samples are shown anyway. */
  liveError: string | null
  topicId: string
}

const DONOR_REASONS: Record<DonorReason, string> = {
  'not-under-donors': 'Donor name is not under donors.probono.eth',
  unresolved: 'Donor name does not resolve to a Hedera account',
  'account-mismatch': "Posted from an account other than the one in the donor's name",
}

const SWAP_REASONS: Record<SwapIgnoredReason, string> = {
  'unknown-decision': 'it names no decision on the feed',
  'unverified-decision': 'the decision is unverified',
  'rejected-decision': 'the decision was rejected',
  'no-swap-proposed': 'the decision did not propose a swap',
  'other-account': "it was posted from an account other than the donor's",
  'before-decision': 'it was posted before the decision',
  duplicate: 'an earlier swap already executed this decision',
}

// ---------------------------------------------------------------------------------------------
// Reads

type Feed = ReturnType<typeof decodeTreasury> & ReturnType<typeof deriveDecisions>

async function readFeed(client: QueryClient, signal?: AbortSignal): Promise<Feed> {
  const topic = probono.topics.requests.id
  const decoded = decodeTreasury(topic, await readTopic(topic, signal))
  const ens = await ensAccounts(client, donorNamesToResolve(decoded.decisions))
  const accounts = ens?.accounts ?? new Map<string, string | null>()
  return { ...decoded, ...deriveDecisions(decoded.decisions, decoded.swaps, accounts) }
}

const swapTxs = z.object({
  transactions: z.array(
    z.object({
      transaction_id: z.string(),
      consensus_timestamp: z.string(),
      result: z.string(),
      nonce: z.number().int().nullish(),
      charged_tx_fee: z.number().int().nullish(),
      transfers: z.array(z.object({ account: z.string(), amount: z.number().int() })).nullish(),
      token_transfers: z
        .array(
          z.object({
            token_id: z.string(),
            account: z.string(),
            amount: z.union([z.number().int(), z.string().regex(/^-?\d+$/)]),
          }),
        )
        .nullish(),
    }),
  ),
})

/** A transaction once found never changes: keep it for the session. */
const foundTxs = new Map<string, LedgerSwap>()

async function readSwapTx(
  txId: string,
  account: string,
  signal?: AbortSignal,
): Promise<LedgerState> {
  const id = toMirrorTxId(txId)
  const found = (l: LedgerSwap): LedgerState => ({
    state: 'found',
    result: l.result,
    consensusTimestamp: l.consensusTimestamp,
    at: iso(consensusToMs(l.consensusTimestamp)),
    usdcIn: usdc(l.usdcIn),
    hbarOut: hbar(l.hbarOut),
  })
  const cached = foundTxs.get(`${id}/${account}`)
  if (cached) return found(cached)
  try {
    const res = await mirrorGet(`/api/v1/transactions/${id}`, swapTxs, signal)
    const ledger = res ? ledgerSwap(res.transactions, account, USDC.tokenId) : null
    if (!ledger) return { state: 'missing' }
    foundTxs.set(`${id}/${account}`, ledger)
    return found(ledger)
  } catch (err) {
    if (signal?.aborted) throw err
    return { state: 'unreadable', error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------------------------------------------------------------------------------------------
// Live decision → page shape

const ref = (label: string, m: { topicId: string; sequence: number; consensusAt: number }) => ({
  label,
  topicId: m.topicId,
  sequence: m.sequence,
  at: iso(m.consensusAt),
})

function checkText(c: SwapCheck): string {
  switch (c.kind) {
    case 'amount-differs':
      return `The swap sent ${formatAmount(hbar(c.sent))}, but the decision approved ${formatAmount(hbar(c.approved))}.`
    case 'min-out-below-floor':
      return `The swap's minimum out of ${formatAmount(usdc(c.minOut))} is below the ${formatAmount(usdc(c.floor))} the slippage limit allows.`
  }
}

function ledgerNotes(swap: DecisionSwap, donorAccount: string | null): string[] {
  const notes: string[] = []
  const l = swap.ledger
  if (l.state === 'missing')
    notes.push(`The Mirror Node has no transaction ${swap.txId}. The swap cannot be confirmed.`)
  if (l.state === 'unreadable')
    notes.push(`The swap transaction could not be read from the Mirror Node: ${l.error}`)
  if (l.state !== 'found') return notes
  if (l.result !== 'SUCCESS') notes.push(`The swap transaction failed on the ledger: ${l.result}.`)
  else {
    if (l.usdcIn.value !== swap.usdcOut.value)
      notes.push(
        `The ledger shows ${formatAmount(l.usdcIn)} credited to the donor account; the swap record says ${formatAmount(swap.usdcOut)}.`,
      )
    if (l.hbarOut.value !== swap.hbarIn.value)
      notes.push(
        `The ledger shows ${formatAmount(l.hbarOut)} debited from the donor account (fee excluded); the swap record says ${formatAmount(swap.hbarIn)}.`,
      )
  }
  const payer = swap.txId.split(/[-@]/)[0]
  if (donorAccount && payer !== donorAccount)
    notes.push(
      `The swap transaction was paid by ${payer}, not by the donor account ${donorAccount}.`,
    )
  return notes
}

async function liveView(d: DerivedDecision, signal?: AbortSignal): Promise<DecisionView> {
  const b = d.record.body
  const donorAccount = d.author.donorAccount
  let swap: DecisionSwap | null = null
  const notes: string[] = []
  if (d.swap) {
    const s = d.swap.body
    swap = {
      hbarIn: hbar(s.hbarIn),
      usdcOut: usdc(s.usdcOut),
      minOut: usdc(s.minOut),
      txId: s.txId,
      record: ref('treasury.swap', d.swap),
      ledger: await readSwapTx(s.txId, donorAccount ?? '', signal),
    }
    notes.push(...swapChecks(b, s).map(checkText), ...ledgerNotes(swap, donorAccount))
  }
  for (const x of d.ignoredSwaps)
    notes.push(
      `A treasury.swap for this decision (HCS #${x.swap.sequence}) was ignored: ${SWAP_REASONS[x.reason]}.`,
    )
  const quoteAt = b.quote.at * 1000
  return {
    decisionId: b.decisionId,
    sample: false,
    donor: b.donor,
    verification: d.author.verified
      ? { state: 'verified', donorAccount: d.author.donorAccount }
      : {
          state: 'unverified',
          reason: DONOR_REASONS[d.author.reason],
          donorAccount: d.author.donorAccount,
        },
    postedBy: d.record.payer,
    proposedAt: iso(d.record.consensusAt),
    policyHash: b.policyHash,
    inputsHash: b.inputsHash,
    grantId: null,
    action: b.action,
    amount: hbar(b.amount),
    quote: {
      hbarIn: hbar(b.quote.hbarIn),
      usdcOut: usdc(b.quote.usdcOut),
      at: iso(quoteAt),
      rate: quotedRate(BigInt(b.quote.hbarIn), BigInt(b.quote.usdcOut), USDC.decimals),
      venue: null,
      ageSec: Math.round((d.record.consensusAt - quoteAt) / 1000),
    },
    slippageLimitBps: b.slippageLimit,
    minOutFloor: usdc(minOutFloor(BigInt(b.quote.usdcOut), b.slippageLimit)),
    reason: b.reason,
    verdict: b.verdict,
    failedRule: b.failedRule ?? null,
    rules: [],
    record: ref('treasury.decision', d.record),
    swap,
    notes,
  }
}

// ---------------------------------------------------------------------------------------------
// Sample decision → page shape

const SAMPLE_ACTIONS: Record<SampleDecision['action'], Action> = {
  swap_full: 'full',
  swap_part: 'partial',
  wait: 'wait',
  skip: 'skip',
}

function sampleView(d: SampleDecision): DecisionView {
  const rate = d.quote.usdcPerHbar
  return {
    decisionId: d.decisionId,
    sample: true,
    donor: d.donor,
    verification: { state: 'sample' },
    postedBy: null,
    proposedAt: d.proposedAt,
    policyHash: d.policyHash,
    inputsHash: d.inputsHash,
    grantId: d.grantId,
    action: SAMPLE_ACTIONS[d.action],
    amount: d.amount,
    quote: {
      hbarIn: d.amount,
      usdcOut: d.quote.expectedOut,
      at: d.quote.quotedAt,
      rate,
      venue: d.quote.venue,
      ageSec: Math.round((Date.parse(d.proposedAt) - Date.parse(d.quote.quotedAt)) / 1000),
    },
    slippageLimitBps: d.slippageLimitBps,
    minOutFloor: {
      ...d.quote.expectedOut,
      value: minOutFloor(d.quote.expectedOut.value, d.slippageLimitBps),
    },
    reason: d.reason,
    verdict: d.verdict,
    failedRule: d.failedRule,
    rules: d.rules,
    record: { label: 'treasury.decision', ...d.record, at: d.proposedAt },
    swap: d.swap && {
      hbarIn: d.swap.hbarIn,
      usdcOut: d.swap.usdcOut,
      minOut: d.swap.minOut,
      txId: d.swap.txId,
      record: null,
      ledger: { state: 'sample', at: d.swap.executedAt },
    },
    notes: [],
  }
}

// ---------------------------------------------------------------------------------------------
// Public reads

const byNewest = (a: DecisionView, b: DecisionView) => b.proposedAt.localeCompare(a.proposedAt)

/** Every decision, or one donor's, newest first by consensus time. */
export async function fetchDecisionList(
  client: QueryClient,
  donor: string | null,
  signal?: AbortSignal,
): Promise<DecisionList> {
  const mine = (d: { donor: string }) => donor === null || d.donor === donor
  const live = (async () => {
    const feed = await readFeed(client, signal)
    const verified = await Promise.all(
      feed.verified.filter((d) => mine(d.record.body)).map((d) => liveView(d, signal)),
    )
    const unverified = await Promise.all(
      feed.unverified.filter((d) => mine(d.record.body)).map((d) => liveView(d, signal)),
    )
    return { feed, verified: verified.sort(byNewest), unverified: unverified.sort(byNewest) }
  })()
  const samples = env.mocks ? fetchDecisions(signal) : Promise.resolve([])
  const [liveResult, sampleResult] = await Promise.allSettled([live, samples])

  if (liveResult.status === 'rejected' && !env.mocks) throw liveResult.reason
  if (sampleResult.status === 'rejected') throw sampleResult.reason
  const sampleViews = sampleResult.value.filter(mine).map(sampleView).sort(byNewest)
  const topicId = probono.topics.requests.id
  if (liveResult.status === 'rejected') {
    const reason = liveResult.reason
    return {
      decisions: sampleViews,
      unverified: [],
      invalid: 0,
      other: 0,
      duplicates: 0,
      orphanSwaps: 0,
      liveError: reason instanceof Error ? reason.message : String(reason),
      topicId,
    }
  }
  const { feed, verified, unverified } = liveResult.value
  const liveIds = new Set(verified.map((d) => d.decisionId))
  return {
    decisions: [...verified, ...sampleViews.filter((d) => !liveIds.has(d.decisionId))],
    unverified,
    invalid: feed.invalid,
    other: feed.other,
    duplicates: feed.duplicates,
    orphanSwaps: feed.orphanSwaps.length,
    liveError: null,
    topicId,
  }
}

/** A live decision (verified first, then unverified), else a sample with VITE_MOCKS=1. */
export async function fetchDecisionDetail(
  client: QueryClient,
  decisionId: string,
  signal?: AbortSignal,
): Promise<DecisionView> {
  let liveError: unknown = null
  try {
    const feed = await readFeed(client, signal)
    const found =
      feed.verified.find((d) => d.record.body.decisionId === decisionId) ??
      feed.unverified.find((d) => d.record.body.decisionId === decisionId)
    if (found) return await liveView(found, signal)
  } catch (err) {
    if (!env.mocks) throw err
    liveError = err
  }
  if (env.mocks) {
    try {
      return sampleView(await fetchDecision(decisionId, signal))
    } catch (err) {
      if (liveError && isNotFound(err)) throw liveError
      if (isNotFound(err)) throw new DecisionNotFoundError(`No decision ${decisionId}.`)
      throw err
    }
  }
  throw new DecisionNotFoundError(`No decision ${decisionId}.`)
}

export const isSwapAction = (a: Action) => a === 'full' || a === 'partial'

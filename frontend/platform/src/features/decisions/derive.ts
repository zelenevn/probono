import { DONORS_PARENT } from '../grants/derive'
import type { TreasuryDecision, TreasuryMessage, TreasurySwap } from './messages'
import { verdictIssues } from './rules'

/**
 * Treasury decisions derived from the request feed, as pure functions. No fetching here:
 * source.ts reads the feed, ENS and the swap transactions; this file decides what they mean.
 * The rules (T18, until T15's indexer takes over):
 *
 * - Authorship. A treasury.decision counts only if its HCS payer is the `hedera.account` of the
 *   donor name it gives, and that name is `<label>.donors.probono.eth`. Others are listed as
 *   unverified with the reason.
 * - Identity. The first verified decision with a decisionId wins; later ones with that ID are
 *   duplicates. Unverified decisions never shadow a verified one.
 * - A treasury.swap counts only for a verified, approved decision that proposed a swap (`full` or
 *   `partial`), posted after it from the same donor account. The first such swap wins. Any other
 *   swap is ignored and, when it names a known decision, disclosed on that decision.
 */

type Decision = TreasuryMessage<TreasuryDecision>
type Swap = TreasuryMessage<TreasurySwap>

// ---------------------------------------------------------------------------------------------
// Authorship

export type DonorReason = 'not-under-donors' | 'unresolved' | 'account-mismatch'

export type DonorAuthorship =
  | { verified: true; donorAccount: string }
  | { verified: false; reason: DonorReason; donorAccount: string | null }

const DONOR_NAME = new RegExp(
  `^[a-z0-9]([a-z0-9-]*[a-z0-9])?\\.${DONORS_PARENT.replace(/\./g, '\\.')}$`,
)
export const isDonorName = (name: string) => DONOR_NAME.test(name)

/** Donor names whose hedera.account must be read to check these decisions' authors. */
export const donorNamesToResolve = (decisions: Decision[]): string[] =>
  [...new Set(decisions.map((d) => d.body.donor).filter(isDonorName))].sort()

/**
 * `accounts` holds the hedera.account of each name read at one block: a string, or null when the
 * name does not resolve or has no such record. A name missing from the map was not read.
 */
export function checkDonor(
  donor: string,
  payer: string | null,
  accounts: ReadonlyMap<string, string | null>,
): DonorAuthorship {
  if (!isDonorName(donor))
    return { verified: false, reason: 'not-under-donors', donorAccount: null }
  const donorAccount = accounts.get(donor) ?? null
  if (!donorAccount) return { verified: false, reason: 'unresolved', donorAccount: null }
  if (donorAccount !== payer) return { verified: false, reason: 'account-mismatch', donorAccount }
  return { verified: true, donorAccount }
}

// ---------------------------------------------------------------------------------------------
// Decisions and swaps

export type SwapIgnoredReason =
  | 'unknown-decision'
  | 'unverified-decision'
  | 'rejected-decision'
  | 'no-swap-proposed'
  | 'other-account'
  | 'before-decision'
  | 'duplicate'

export type IgnoredSwap = { swap: Swap; reason: SwapIgnoredReason }

export type DerivedDecision = {
  record: Decision
  author: DonorAuthorship
  /** The swap that executed this decision, if one counts. */
  swap: Swap | null
  /** Swaps posted for this decision that do not count, with the reason. */
  ignoredSwaps: IgnoredSwap[]
}

export type DerivedDecisions = {
  verified: DerivedDecision[]
  unverified: DerivedDecision[]
  /** Decisions that reuse a claimed decisionId. */
  duplicates: number
  /** Swaps for no known decision. */
  orphanSwaps: IgnoredSwap[]
}

export const proposesSwap = (d: TreasuryDecision) => d.action === 'full' || d.action === 'partial'

export function deriveDecisions(
  decisions: Decision[],
  swaps: Swap[],
  accounts: ReadonlyMap<string, string | null>,
): DerivedDecisions {
  const all: DerivedDecision[] = [...decisions]
    .sort((a, b) => a.sequence - b.sequence)
    .map((record) => ({
      record,
      author: checkDonor(record.body.donor, record.payer, accounts),
      swap: null,
      ignoredSwaps: [],
    }))

  const claimed = new Set<string>()
  const claim = (d: DerivedDecision) => {
    if (claimed.has(d.record.body.decisionId)) return false
    claimed.add(d.record.body.decisionId)
    return true
  }
  const verified = all.filter((d) => d.author.verified && claim(d))
  const unverified = all.filter((d) => !d.author.verified && claim(d))
  const byId = new Map([...verified, ...unverified].map((d) => [d.record.body.decisionId, d]))

  const orphanSwaps: IgnoredSwap[] = []
  for (const swap of [...swaps].sort((a, b) => a.sequence - b.sequence)) {
    const d = byId.get(swap.body.decisionId)
    if (!d) {
      orphanSwaps.push({ swap, reason: 'unknown-decision' })
      continue
    }
    const reason = swapRejection(d, swap)
    if (reason) d.ignoredSwaps.push({ swap, reason })
    else d.swap = swap
  }
  return { verified, unverified, duplicates: all.length - byId.size, orphanSwaps }
}

function swapRejection(d: DerivedDecision, swap: Swap): SwapIgnoredReason | null {
  if (!d.author.verified) return 'unverified-decision'
  const body = d.record.body
  // The shared rule: only an approved decision can execute a swap.
  if (verdictIssues({ ...body, hasSwap: true }).some((i) => i.path[0] === 'swap'))
    return 'rejected-decision'
  if (!proposesSwap(body)) return 'no-swap-proposed'
  if (swap.payer !== d.author.donorAccount) return 'other-account'
  if (swap.sequence < d.record.sequence) return 'before-decision'
  if (d.swap) return 'duplicate'
  return null
}

// ---------------------------------------------------------------------------------------------
// Numbers derived from the records

/** The least USDC the slippage limit allows: the quoted output less `bps`, rounded down. */
export const minOutFloor = (quotedOut: bigint, bps: number): bigint =>
  (quotedOut * BigInt(10_000 - bps)) / 10_000n

/**
 * USDC per HBAR implied by a quote, as a decimal string with six places, or null for a zero
 * input. HBAR has 8 decimals and USDC 6, so the rate is usdcOut × 100 / hbarIn.
 */
export function quotedRate(hbarIn: bigint, usdcOut: bigint, usdcDecimals = 6, hbarDecimals = 8) {
  if (hbarIn <= 0n) return null
  const places = 6
  const scaled = (usdcOut * 10n ** BigInt(hbarDecimals - usdcDecimals + places)) / hbarIn
  const digits = scaled.toString().padStart(places + 1, '0')
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`
}

export type SwapCheck =
  | { kind: 'amount-differs'; approved: bigint; sent: bigint }
  | { kind: 'min-out-below-floor'; floor: bigint; minOut: bigint }

/** Where a counted swap departs from its decision: shown, not hidden. */
export function swapChecks(d: TreasuryDecision, s: TreasurySwap): SwapCheck[] {
  const checks: SwapCheck[] = []
  if (BigInt(s.hbarIn) !== BigInt(d.amount))
    checks.push({ kind: 'amount-differs', approved: BigInt(d.amount), sent: BigInt(s.hbarIn) })
  const floor = minOutFloor(BigInt(d.quote.usdcOut), d.slippageLimit)
  if (BigInt(s.minOut) < floor)
    checks.push({ kind: 'min-out-below-floor', floor, minOut: BigInt(s.minOut) })
  return checks
}

// ---------------------------------------------------------------------------------------------
// The swap transaction on the ledger

export type MirrorSwapTx = {
  transaction_id: string
  consensus_timestamp: string
  result: string
  nonce?: number | null
  charged_tx_fee?: number | null
  transfers?: { account: string; amount: number }[] | null
  token_transfers?: { token_id: string; account: string; amount: number | string }[] | null
}

export type LedgerSwap = {
  result: string
  consensusTimestamp: string
  /** USDC credited to the donor account across the transaction and its child records. */
  usdcIn: bigint
  /** HBAR debited from the donor account, without the fee it paid. */
  hbarOut: bigint
}

/**
 * What the ledger says a swap transaction did for `account`. The Mirror Node lists the parent
 * transaction (nonce 0) and any child records (token moves made inside a contract call) under one
 * ID; their transfers are summed, the result and time are the parent's.
 */
export function ledgerSwap(
  txs: MirrorSwapTx[],
  account: string,
  tokenId: string,
): LedgerSwap | null {
  const parent = txs.find((t) => (t.nonce ?? 0) === 0) ?? txs[0]
  if (!parent) return null
  let usdc = 0n
  let hbar = 0n
  for (const t of txs) {
    if (t.result !== 'SUCCESS') continue
    for (const x of t.token_transfers ?? [])
      if (x.token_id === tokenId && x.account === account) usdc += BigInt(x.amount)
    for (const x of t.transfers ?? []) if (x.account === account) hbar += BigInt(x.amount)
  }
  const payer = parent.transaction_id.split('-')[0]
  const fee =
    payer === account && parent.result === 'SUCCESS' ? BigInt(parent.charged_tx_fee ?? 0) : 0n
  const hbarOut = -hbar - fee
  return {
    result: parent.result,
    consensusTimestamp: parent.consensus_timestamp,
    usdcIn: usdc > 0n ? usdc : 0n,
    hbarOut: hbarOut > 0n ? hbarOut : 0n,
  }
}

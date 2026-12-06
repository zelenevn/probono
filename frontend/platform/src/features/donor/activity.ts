import { checkDonor, type DonorReason } from '../decisions/derive'
import type { TreasuryDecision, TreasuryMessage } from '../decisions/messages'
import type { FeedMessage, GrantFunding, GrantRequest } from '../grants/messages'

/**
 * A donor agent's public activity, derived from the request feed as pure functions (source.ts
 * reads the feed, ENS and the Mirror Node). The rule, as for decisions: a message counts as the
 * donor's only if it names the donor and its HCS payer is the `hedera.account` of the donor's
 * name under donors.probono.eth. Messages naming the donor from any other account are counted
 * and disclosed, never shown as the donor's.
 */

/** The five checks a donor agent records in every grant.funding message, in this order. */
export const FUNDING_CHECKS = ['labName', 'accountKey', 'providers', 'budget', 'mandate'] as const
export type FundingCheckId = (typeof FUNDING_CHECKS)[number]

export const FUNDING_CHECK_TITLES: Record<FundingCheckId, string> = {
  labName: 'Lab identity',
  accountKey: 'Grant account key',
  providers: 'Provider eligibility',
  budget: 'Budget',
  mandate: 'Donor’s limits',
}

const FUNDING_CHECK_DETAILS: Record<FundingCheckId, [pass: string, fail: string]> = {
  labName: [
    "The lab's name points to the account that published the grant.",
    "The lab's name does not point to the account that published the grant.",
  ],
  accountKey: [
    "The grant account can spend only with Probono's approval of each payment.",
    'The grant account key is not the expected one.',
  ],
  providers: [
    'Every provider in the plan is a listed, active Probono provider.',
    'A provider in the plan is not listed or not active.',
  ],
  budget: [
    "The budget equals the plan at the providers' current prices.",
    "The budget does not match the plan at the providers' current prices.",
  ],
  mandate: ["The gift fits the donor's limits.", "The gift does not fit the donor's limits."],
}

export type FundingCheck = {
  id: FundingCheckId
  result: 'pass' | 'fail'
  detail: string
  reason: string | null
}

export type DonorFunding = {
  grantId: string
  /** From the grant's request on the feed; null when the feed holds no request for it. */
  title: string | null
  lab: string | null
  /** USDC, smallest unit. */
  amount: bigint
  txId: string
  /** The transfer's payer (the account in the transaction ID) is the donor's account. */
  paidByDonor: boolean
  checks: FundingCheck[]
  sequence: number
  topicId: string
  at: number
}

export type DonorDecision = {
  decisionId: string
  policyHash: string
  verdict: TreasuryDecision['verdict']
  sequence: number
  at: number
}

export type DonorActivity = {
  donor: string
  /** hedera.account in the donor's name, or null when it has none. */
  account: string | null
  /** Why messages naming this donor cannot count, when that applies to all of them. */
  problem: DonorReason | null
  fundings: DonorFunding[]
  /** Verified decisions, newest first. */
  decisions: DonorDecision[]
  /** policyHash of the newest verified decision: the mandate in force, by hash only. */
  policyHash: string | null
  /** Distinct policy hashes across the donor's verified decisions. */
  policyHashes: number
  /** Messages naming this donor that were posted from another account. */
  foreign: number
}

export function fundingChecks(checks: GrantFunding['checks']): FundingCheck[] {
  return FUNDING_CHECKS.map((id) => {
    const passed = checks[id]
    const [pass, fail] = FUNDING_CHECK_DETAILS[id]
    return {
      id,
      result: passed ? 'pass' : 'fail',
      detail: passed ? pass : fail,
      reason: null,
    }
  })
}

/** The payer of a Hedera transaction: the account in `0.0.x-sss-nnn` or `0.0.x@sss.nnn`. */
export const txPayer = (txId: string) => txId.split(/[-@]/)[0] ?? ''

export function deriveDonorActivity({
  donor,
  accounts,
  fundings,
  requests,
  decisions,
}: {
  donor: string
  /** hedera.account per name, read from ENS; a missing name was not read. */
  accounts: ReadonlyMap<string, string | null>
  fundings: FeedMessage<GrantFunding>[]
  requests: FeedMessage<GrantRequest>[]
  decisions: TreasuryMessage<TreasuryDecision>[]
}): DonorActivity {
  const probe = checkDonor(donor, null, accounts)
  const account = probe.donorAccount
  const problem = !probe.verified && probe.reason !== 'account-mismatch' ? probe.reason : null
  let foreign = 0

  // The first request per grantId names the grant, as on the grant pages.
  const requestById = new Map<string, GrantRequest>()
  for (const r of [...requests].sort((a, b) => a.sequence - b.sequence))
    if (!requestById.has(r.body.grantId)) requestById.set(r.body.grantId, r.body)

  const seenTx = new Set<string>()
  const mine: DonorFunding[] = []
  for (const f of [...fundings].sort((a, b) => a.sequence - b.sequence)) {
    if (f.body.donor !== donor) continue
    if (!checkDonor(donor, f.payer, accounts).verified) {
      foreign++
      continue
    }
    // One funding transfer, one row: a repeated message for the same transaction is skipped.
    if (seenTx.has(f.body.txId)) continue
    seenTx.add(f.body.txId)
    const request = requestById.get(f.body.grantId)
    mine.push({
      grantId: f.body.grantId,
      title: request?.title ?? null,
      lab: request?.lab ?? null,
      amount: BigInt(f.body.amount),
      txId: f.body.txId,
      paidByDonor: txPayer(f.body.txId) === account,
      checks: fundingChecks(f.body.checks),
      sequence: f.sequence,
      topicId: f.topicId,
      at: f.consensusAt,
    })
  }

  const decided: DonorDecision[] = []
  const seenDecision = new Set<string>()
  for (const d of [...decisions].sort((a, b) => a.sequence - b.sequence)) {
    if (d.body.donor !== donor) continue
    if (!checkDonor(donor, d.payer, accounts).verified) {
      foreign++
      continue
    }
    if (seenDecision.has(d.body.decisionId)) continue
    seenDecision.add(d.body.decisionId)
    decided.push({
      decisionId: d.body.decisionId,
      policyHash: d.body.policyHash,
      verdict: d.body.verdict,
      sequence: d.sequence,
      at: d.consensusAt,
    })
  }

  mine.reverse()
  decided.reverse()
  return {
    donor,
    account,
    problem,
    fundings: mine,
    decisions: decided,
    policyHash: decided[0]?.policyHash ?? null,
    policyHashes: new Set(decided.map((d) => d.policyHash)).size,
    foreign,
  }
}

/** Total USDC the donor's agent recorded as given (smallest unit). */
export const totalGiven = (a: DonorActivity) => a.fundings.reduce((s, f) => s + f.amount, 0n)

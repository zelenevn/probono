import type { Contribution, GrantStateName, UsdcMovement, UsdcTransfer } from './grant-state.ts'

export const returnKinds = ['excess', 'expired', 'unspent'] as const

export type ReturnKind = (typeof returnKinds)[number]

export const MAX_MEMO_BYTES = 100

export type ReturnTransfer = {
  transactionId: string
  consensusTimestamp: string
  memo: string
  kind: ReturnKind | null
  grantId: string | null
  credits: UsdcMovement[]
}

export type ContributionReturn = {
  transactionId: string
  contributor: string
  excessDue: bigint
  refundDue: bigint
  returnedExcess: bigint
  returnedRefund: bigint
}

export type ReturnProblemReason =
  | 'unrecognised_memo'
  | 'another_grant'
  | 'not_a_contributor'
  | 'more_than_owed'

export type ReturnProblem = { transactionId: string; reason: ReturnProblemReason }

export type ReturnAccount = {
  contributionReturns: ContributionReturn[]
  returnProblems: ReturnProblem[]
}

const memoPattern = /^probono:return:(excess|expired|unspent):([a-z0-9-]{4,40})$/

export function returnMemo(kind: ReturnKind, grantId: string): string {
  return `probono:return:${kind}:${grantId}`
}

export function parseReturnMemo(memo: string): { kind: ReturnKind; grantId: string } | null {
  const match = memoPattern.exec(memo)
  if (!match) return null
  const [, kind, grantId] = match
  return { kind: kind as ReturnKind, grantId: grantId ?? '' }
}

export function returnTransferOf(transfer: UsdcTransfer, grantAccountId: string): ReturnTransfer {
  const memo = transfer.memo ?? ''
  const label = parseReturnMemo(memo)
  return {
    transactionId: transfer.transactionId,
    consensusTimestamp: transfer.consensusTimestamp,
    memo,
    kind: label?.kind ?? null,
    grantId: label?.grantId ?? null,
    credits: transfer.movements.filter((m) => m.account !== grantAccountId && m.amount > 0n),
  }
}

export function unspentShares(contributions: readonly Contribution[], unspent: bigint): bigint[] {
  const total = contributions.reduce((sum, contribution) => sum + contribution.accepted, 0n)
  if (total === 0n) return contributions.map(() => 0n)
  const shares = contributions.map((contribution) => (unspent * contribution.accepted) / total)
  const remainder = unspent - shares.reduce((sum, share) => sum + share, 0n)
  const first = contributions.findIndex((contribution) => contribution.accepted > 0n)
  shares[first] = (shares[first] ?? 0n) + remainder
  return shares
}

export function refundDues(
  contributions: readonly Contribution[],
  state: GrantStateName,
  spent: bigint,
): bigint[] {
  if (state === 'expired') return contributions.map((contribution) => contribution.accepted)
  if (state !== 'active' && state !== 'closed') return contributions.map(() => 0n)
  const accepted = contributions.reduce((sum, contribution) => sum + contribution.accepted, 0n)
  const unspent = accepted > spent ? accepted - spent : 0n
  return unspentShares(contributions, unspent)
}

function take(wanted: bigint, room: bigint): bigint {
  if (room <= 0n) return 0n
  return wanted < room ? wanted : room
}

function creditProblem(
  entries: ContributionReturn[],
  credit: UsdcMovement,
  kind: ReturnKind,
): ReturnProblemReason | null {
  const slots = entries.filter((entry) => entry.contributor === credit.account)
  if (slots.length === 0) return 'not_a_contributor'
  let left = credit.amount
  for (const slot of slots) {
    const taken = take(left, slot.excessDue - slot.returnedExcess)
    slot.returnedExcess += taken
    left -= taken
  }
  if (kind !== 'excess') {
    for (const slot of slots) {
      const taken = take(left, slot.refundDue - slot.returnedRefund)
      slot.returnedRefund += taken
      left -= taken
    }
  }
  return left > 0n ? 'more_than_owed' : null
}

function transferProblem(
  entries: ContributionReturn[],
  transfer: ReturnTransfer,
  grantId: string,
): ReturnProblemReason | null {
  if (transfer.kind === null) return 'unrecognised_memo'
  if (transfer.grantId !== grantId) return 'another_grant'
  let problem: ReturnProblemReason | null = null
  for (const credit of transfer.credits) {
    problem = creditProblem(entries, credit, transfer.kind) ?? problem
  }
  return problem
}

export function attributeReturns(
  contributions: readonly Contribution[],
  dues: readonly bigint[],
  transfers: readonly ReturnTransfer[],
  grantId: string,
): ReturnAccount {
  const contributionReturns = contributions.map((contribution, index) => ({
    transactionId: contribution.transactionId,
    contributor: contribution.contributor,
    excessDue: contribution.excess,
    refundDue: dues[index] ?? 0n,
    returnedExcess: 0n,
    returnedRefund: 0n,
  }))
  const returnProblems: ReturnProblem[] = []
  for (const transfer of transfers) {
    const reason = transferProblem(contributionReturns, transfer, grantId)
    if (reason) returnProblems.push({ transactionId: transfer.transactionId, reason })
  }
  return { contributionReturns, returnProblems }
}

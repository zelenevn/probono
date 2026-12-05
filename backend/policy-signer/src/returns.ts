import type { Contribution, GrantStateName, UsdcMovement, UsdcTransfer } from './grant-state.ts'

const returnKinds = ['excess', 'expired', 'unspent'] as const

export type ReturnKind = (typeof returnKinds)[number]

export type ReturnLabel = { readonly kind: ReturnKind; readonly grantId: string }

export type ReturnTransfer = {
  readonly transactionId: string
  readonly consensusTimestamp: string
  readonly memo: string
  readonly label: ReturnLabel | null
  readonly credits: readonly UsdcMovement[]
}

export type ContributionReturn = {
  readonly transactionId: string
  readonly contributor: string
  readonly excessDue: bigint
  readonly refundDue: bigint
  readonly returnedExcess: bigint
  readonly returnedRefund: bigint
}

export type DueContribution = { contribution: Contribution; refundDue: bigint }

export type ReturnProblemReason =
  | 'unrecognised_memo'
  | 'another_grant'
  | 'not_a_contributor'
  | 'more_than_owed'

export type ReturnProblem = { readonly transactionId: string; readonly reason: ReturnProblemReason }

type Allocation = {
  -readonly [field in keyof ContributionReturn]: ContributionReturn[field]
}

const memoPattern = new RegExp(`^probono:return:(${returnKinds.join('|')}):([a-z0-9-]{4,40})$`)

function isReturnKind(text: string): text is ReturnKind {
  return (returnKinds as readonly string[]).includes(text)
}

export function returnMemo(kind: ReturnKind, grantId: string): string {
  return `probono:return:${kind}:${grantId}`
}

export function parseReturnMemo(memo: string): ReturnLabel | null {
  const [, kind, grantId] = memoPattern.exec(memo) ?? []
  if (kind === undefined || grantId === undefined || !isReturnKind(kind)) return null
  return { kind, grantId }
}

export function returnTransferOf(transfer: UsdcTransfer, grantAccountId: string): ReturnTransfer {
  return {
    transactionId: transfer.transactionId,
    consensusTimestamp: transfer.consensusTimestamp,
    memo: transfer.memo,
    label: parseReturnMemo(transfer.memo),
    credits: transfer.movements.filter((m) => m.account !== grantAccountId && m.amount > 0n),
  }
}

export function unspentShares(contributions: readonly Contribution[], unspent: bigint): bigint[] {
  const total = contributions.reduce((sum, contribution) => sum + contribution.accepted, 0n)
  const shares = contributions.map((contribution) =>
    total === 0n ? 0n : (unspent * contribution.accepted) / total,
  )
  const first = contributions.findIndex((contribution) => contribution.accepted > 0n)
  if (first === -1) return shares
  const remainder = unspent - shares.reduce((sum, share) => sum + share, 0n)
  return shares.map((share, index) => (index === first ? share + remainder : share))
}

function refundDueAmounts(
  contributions: readonly Contribution[],
  state: GrantStateName,
  spent: bigint,
): bigint[] {
  if (state === 'expired') return contributions.map((contribution) => contribution.accepted)
  if (state !== 'active' && state !== 'closed') return contributions.map(() => 0n)
  const accepted = contributions.reduce((sum, contribution) => sum + contribution.accepted, 0n)
  return unspentShares(contributions, accepted > spent ? accepted - spent : 0n)
}

export function refundDues(
  contributions: readonly Contribution[],
  state: GrantStateName,
  spent: bigint,
): DueContribution[] {
  const amounts = refundDueAmounts(contributions, state, spent)
  return contributions.map((contribution, index) => ({
    contribution,
    refundDue: amounts[index] ?? 0n,
  }))
}

function take(wanted: bigint, room: bigint): bigint {
  if (room <= 0n) return 0n
  return wanted < room ? wanted : room
}

function allocateExcess(slots: Allocation[], amount: bigint): bigint {
  let left = amount
  for (const slot of slots) {
    const taken = take(left, slot.excessDue - slot.returnedExcess)
    slot.returnedExcess += taken
    left -= taken
  }
  return left
}

function allocateRefund(slots: Allocation[], amount: bigint): bigint {
  let left = amount
  for (const slot of slots) {
    const taken = take(left, slot.refundDue - slot.returnedRefund)
    slot.returnedRefund += taken
    left -= taken
  }
  return left
}

function applyCredit(
  allocations: Allocation[],
  credit: UsdcMovement,
  kind: ReturnKind,
): ReturnProblemReason | null {
  const slots = allocations.filter((slot) => slot.contributor === credit.account)
  if (slots.length === 0) return 'not_a_contributor'
  const afterExcess = allocateExcess(slots, credit.amount)
  const left = kind === 'excess' ? afterExcess : allocateRefund(slots, afterExcess)
  return left > 0n ? 'more_than_owed' : null
}

function applyTransfer(
  allocations: Allocation[],
  transfer: ReturnTransfer,
  grantId: string,
): ReturnProblemReason | null {
  if (transfer.label === null) return 'unrecognised_memo'
  if (transfer.label.grantId !== grantId) return 'another_grant'
  let problem: ReturnProblemReason | null = null
  for (const credit of transfer.credits) {
    problem = applyCredit(allocations, credit, transfer.label.kind) ?? problem
  }
  return problem
}

export function attributeReturns(
  dues: readonly DueContribution[],
  transfers: readonly ReturnTransfer[],
  grantId: string,
): {
  contributionReturns: readonly ContributionReturn[]
  returnProblems: readonly ReturnProblem[]
} {
  const allocations: Allocation[] = dues.map(({ contribution, refundDue }) => ({
    transactionId: contribution.transactionId,
    contributor: contribution.contributor,
    excessDue: contribution.excess,
    refundDue,
    returnedExcess: 0n,
    returnedRefund: 0n,
  }))
  const returnProblems: ReturnProblem[] = []
  for (const transfer of transfers) {
    const reason = applyTransfer(allocations, transfer, grantId)
    if (reason) returnProblems.push({ transactionId: transfer.transactionId, reason })
  }
  return { contributionReturns: allocations.map((slot) => ({ ...slot })), returnProblems }
}

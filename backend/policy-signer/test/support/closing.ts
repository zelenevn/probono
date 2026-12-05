import { config, type GrantRequest, type Message, type TopicMessage } from '@probono/shared'
import { planClosing } from '../../src/closing.ts'
import {
  deriveGrantState,
  type GrantLedger,
  type UsdcMovement,
  type UsdcTransfer,
} from '../../src/grant-state.ts'
import type { Reservation } from '../../src/reservations.ts'
import { type ReturnKind, returnMemo } from '../../src/returns.ts'

export const GRANT = '0.0.500'
export const LAB = '0.0.600'
export const OPERATOR = '0.0.700'
export const FEE_PAYER = config.facilitator.feePayer
export const PROVIDER = '0.0.900'
export const DONOR_A = '0.0.801'
export const DONOR_B = '0.0.802'
export const DONOR_C = '0.0.803'
export const GRANT_ID = 'grant-close-01'
export const FUND_BY = 1_000
export const SPEND_BY = 2_000
export const BUDGET = 20_000n

export type Scenario = {
  transfers: UsdcTransfer[]
  messages: TopicMessage[]
  reservations: Reservation[]
  now: number
}

export function grantRequest(overrides: Partial<GrantRequest> = {}): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId: GRANT_ID,
    lab: 'lab-a.probono.eth',
    title: 'Closing test',
    specUri: 'https://example.org/spec.md',
    specHash: 'a'.repeat(64),
    plan: [{ provider: 'node-1.providers.probono.eth', model: 'm', calls: 2, unitPrice: '10000' }],
    budget: BUDGET.toString(),
    fundBy: FUND_BY,
    spendBy: SPEND_BY,
    account: GRANT,
    ...overrides,
  }
}

export function posted(message: Message, payer: string, seconds: number): TopicMessage {
  return { sequenceNumber: seconds, consensusTimestamp: `${seconds}.000000000`, payer, message }
}

export const requested = posted(grantRequest(), LAB, 100)

export function resultPosted(seconds: number): TopicMessage {
  return posted(
    {
      v: 1,
      type: 'grant.result',
      grantId: GRANT_ID,
      resultUri: 'https://example.org/result',
      resultHash: 'b'.repeat(64),
    },
    LAB,
    seconds,
  )
}

function transactionId(payer: string, seconds: number): string {
  return `${payer}-${seconds}-000000000`
}

export function contribution(donor: string, amount: bigint, seconds: number): UsdcTransfer {
  return {
    transactionId: transactionId(donor, seconds),
    consensusTimestamp: `${seconds}.000000001`,
    memo: '',
    movements: [
      { account: donor, amount: -amount },
      { account: GRANT, amount },
    ],
  }
}

export function irregularCredit(amount: bigint, seconds: number): UsdcTransfer {
  const half = amount / 2n
  return {
    transactionId: transactionId(DONOR_C, seconds),
    consensusTimestamp: `${seconds}.000000001`,
    memo: '',
    movements: [
      { account: DONOR_A, amount: -half },
      { account: DONOR_B, amount: half - amount },
      { account: GRANT, amount },
    ],
  }
}

export function payment(amount: bigint, seconds: number): UsdcTransfer {
  return {
    transactionId: transactionId(FEE_PAYER, seconds),
    consensusTimestamp: `${seconds}.000000001`,
    memo: '',
    movements: [
      { account: GRANT, amount: -amount },
      { account: PROVIDER, amount },
    ],
  }
}

export function returnOf(
  kind: ReturnKind,
  credits: readonly UsdcMovement[],
  seconds: number,
  grantId = GRANT_ID,
  payer = OPERATOR,
): UsdcTransfer {
  const total = credits.reduce((sum, credit) => sum + credit.amount, 0n)
  return {
    transactionId: transactionId(payer, seconds),
    consensusTimestamp: `${seconds}.000000001`,
    memo: returnMemo(kind, grantId),
    movements: [{ account: GRANT, amount: -total }, ...credits],
  }
}

export function returned(
  kind: ReturnKind,
  credits: [string, bigint][],
  seconds: number,
  grantId = GRANT_ID,
  payer = OPERATOR,
): UsdcTransfer {
  const movements = credits.map(([account, amount]) => ({ account, amount }))
  return returnOf(kind, movements, seconds, grantId, payer)
}

export function grantBalance(transfers: UsdcTransfer[]): bigint {
  return transfers
    .flatMap((transfer) => transfer.movements)
    .filter((movement) => movement.account === GRANT)
    .reduce((total, movement) => total + movement.amount, 0n)
}

export function derive(
  scenario: Pick<Scenario, 'transfers' | 'messages' | 'now'>,
  balance = grantBalance(scenario.transfers),
): GrantLedger {
  return deriveGrantState({
    grant: { grantId: GRANT_ID, accountId: GRANT, labAccountId: LAB },
    parties: { operatorAccountId: OPERATOR, facilitatorFeePayer: FEE_PAYER },
    transfers: scenario.transfers,
    messages: scenario.messages,
    balance,
    now: scenario.now,
  })
}

export function returnedTotal(ledger: GrantLedger): bigint {
  return ledger.returns
    .flatMap((entry) => entry.credits)
    .reduce((total, credit) => total + credit.amount, 0n)
}

export function irregularTotal(ledger: GrantLedger): bigint {
  return ledger.irregular.reduce((total, credit) => total + credit.amount, 0n)
}

const MAX_ROUNDS = 12

export function runToEnd(start: Scenario): GrantLedger {
  const transfers = [...start.transfers]
  const messages = [...start.messages]
  let now = start.now
  let reservations = start.reservations
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    now += 10
    const ledger = derive({ transfers, messages, now })
    const plan = planClosing(ledger, reservations, now)
    const { step } = plan
    if (step.action === 'transfer') {
      transfers.push(returnOf(step.kind, step.credits, now))
    } else if (step.action === 'post_closed') {
      messages.push(posted(step.message, OPERATOR, now))
    } else if (plan.status === 'waiting_for_reservations') {
      now = Math.max(...reservations.map((reservation) => reservation.lapsesAt))
      reservations = []
    } else if (plan.status === 'running') {
      now = Math.max(now, (ledger.terms?.spendBy ?? now) + 1)
    } else {
      return ledger
    }
  }
  throw new Error('the closing did not settle')
}

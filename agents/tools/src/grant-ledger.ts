import { entityIdPattern } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { fetchWithTimeout, type HttpOptions, RequestFailedError } from './http.ts'
import { amountPattern, isRecord, transactionIdPattern } from './patterns.ts'
import { SIGNER_TIMEOUT_MS } from './signer-client.ts'

export type LedgerPayment = { transactionId: string; amount: bigint }

export type LedgerPlanLine = { provider: string; model: string; calls: number; unitPrice: bigint }

export type GrantLedger = {
  grantId: string
  account: string
  state: string
  title: string | null
  budget: bigint
  plan: LedgerPlanLine[]
  accepted: bigint
  spent: bigint
  refunded: bigint
  reserved: bigint
  payments: LedgerPayment[]
}

function malformed(grantId: string, field: string): ToolsError {
  return new ToolsError(
    'signer_error',
    `the signer's answer to GET /grants/${grantId} has no valid ${field}`,
  )
}

function units(value: unknown, grantId: string, field: string): bigint {
  if (typeof value !== 'string' || !amountPattern.test(value)) throw malformed(grantId, field)
  return BigInt(value)
}

function planLine(value: unknown, grantId: string): LedgerPlanLine {
  if (
    !isRecord(value) ||
    typeof value.provider !== 'string' ||
    typeof value.model !== 'string' ||
    typeof value.calls !== 'number' ||
    !Number.isSafeInteger(value.calls)
  ) {
    throw malformed(grantId, 'plan')
  }
  return {
    provider: value.provider,
    model: value.model,
    calls: value.calls,
    unitPrice: units(value.unitPrice, grantId, 'plan unit price'),
  }
}

function payment(value: unknown, grantId: string): LedgerPayment {
  if (
    !isRecord(value) ||
    typeof value.transactionId !== 'string' ||
    !transactionIdPattern.test(value.transactionId)
  ) {
    throw malformed(grantId, 'payments')
  }
  return {
    transactionId: value.transactionId,
    amount: units(value.amount, grantId, 'payment amount'),
  }
}

export function grantLedgerFrom(answer: unknown, grantId: string): GrantLedger {
  if (!isRecord(answer) || answer.grantId !== grantId) throw malformed(grantId, 'grantId')
  if (typeof answer.account !== 'string' || !entityIdPattern.test(answer.account))
    throw malformed(grantId, 'account')
  if (typeof answer.state !== 'string') throw malformed(grantId, 'state')
  const terms = isRecord(answer.terms) ? answer.terms : null
  if (!Array.isArray(answer.payments)) throw malformed(grantId, 'payments list')
  const payments: unknown[] = answer.payments
  return {
    grantId,
    account: answer.account,
    state: answer.state,
    title: typeof terms?.title === 'string' ? terms.title : null,
    budget: terms ? units(terms.budget, grantId, 'budget') : 0n,
    plan:
      terms && Array.isArray(terms.plan) ? terms.plan.map((line) => planLine(line, grantId)) : [],
    accepted: units(answer.accepted, grantId, 'accepted'),
    spent: units(answer.spent, grantId, 'spent'),
    refunded: units(answer.refunded ?? '0', grantId, 'refunded'),
    reserved: units(answer.reserved ?? '0', grantId, 'reserved'),
    payments: payments.map((entry) => payment(entry, grantId)),
  }
}

export async function readGrantLedger(
  signerUrl: string,
  grantId: string,
  options: HttpOptions = {},
): Promise<GrantLedger> {
  const url = new URL(`/grants/${encodeURIComponent(grantId)}`, signerUrl)
  let response: Response
  try {
    response = await fetchWithTimeout(
      url,
      { headers: { accept: 'application/json' } },
      options,
      SIGNER_TIMEOUT_MS,
    )
  } catch (error) {
    if (error instanceof RequestFailedError) {
      throw new ToolsError('signer_unreachable', `GET /grants/${grantId}: ${error.message}`, {
        cause: error,
      })
    }
    throw error
  }
  if (!response.ok) {
    throw new ToolsError('signer_error', `GET /grants/${grantId} answered ${response.status}`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw new ToolsError(
      'signer_error',
      `the signer's answer to GET /grants/${grantId} is not JSON`,
      {
        cause: error,
      },
    )
  }
  return grantLedgerFrom(body, grantId)
}

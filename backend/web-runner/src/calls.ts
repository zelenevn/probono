import { randomBytes } from 'node:crypto'
import type { TopicRead } from '@probono/shared'
import {
  checkReceipt,
  type GrantCallDeps,
  type GrantCallInput,
  type GrantCallResult,
  grantCall,
  priceProbe,
  ToolsError,
} from '@probono/tools'
import type { CallLog, KeptCall, ReceiptState } from './call-log.ts'
import { exactFields, HttpError, payloadInvalid } from './errors.ts'
import type { GrantDesk } from './grants.ts'
import { providerAndModel } from './quotes.ts'
import { renderCallReport } from './report.ts'

export const MAX_PROMPT_LENGTH = 16_000
export const CALLS_PER_MINUTE = 30
const MINUTE_MS = 60_000
const NO_LIMIT = 2n ** 63n - 1n
const settledReceipts: readonly ReceiptState['status'][] = ['matched', 'mismatched']

export type ReceiptChecker = (transactionId: string) => Promise<ReceiptState>

export type CallDeskDeps = {
  grants: Pick<GrantDesk, 'ownGrant'>
  tools: GrantCallDeps
  readReceipts: (fromSequence: number) => Promise<TopicRead>
  log: CallLog
  runCall?: (input: GrantCallInput) => Promise<GrantCallResult>
  checkReceipt?: ReceiptChecker
  now?: () => number
  newCallId?: () => string
}

export type MadeCall = {
  callId: string
  answer: string
  amount: string
  transactionId: string
  receipt: ReceiptState
}

export type CallDesk = {
  call(accountId: string, grantId: string, body: unknown): Promise<MadeCall>
  list(accountId: string, grantId: string): Promise<{ grantId: string; calls: KeptCall[] }>
  refreshed(grantId: string): Promise<KeptCall[]>
  report(accountId: string, grantId: string): Promise<string>
}

const unchecked: ReceiptState = { status: 'unchecked', sequenceNumber: null, mismatches: [] }

function newCallId(): string {
  return `call-${randomBytes(8).toString('hex')}`
}

function parseCall(body: unknown) {
  const fields = exactFields(body, ['providerName', 'model', 'prompt'])
  const { prompt } = fields
  if (typeof prompt !== 'string' || prompt.trim() === '' || prompt.length > MAX_PROMPT_LENGTH) {
    throw payloadInvalid(
      `prompt must be a non-empty string of at most ${MAX_PROMPT_LENGTH} characters`,
    )
  }
  return { ...providerAndModel(fields), prompt }
}

export function createCallDesk(deps: CallDeskDeps): CallDesk {
  const now = deps.now ?? Date.now
  const busy = new Set<string>()
  const admitted = new Map<string, number[]>()
  const runCall = deps.runCall ?? ((input: GrantCallInput) => grantCall(input, deps.tools))
  const receiptOf: ReceiptChecker =
    deps.checkReceipt ??
    (async (transactionId) => {
      try {
        const check = await checkReceipt(transactionId, {
          recordsDir: deps.tools.recordsDir,
          readReceipts: deps.readReceipts,
          fromSequence: 1,
          now,
        })
        return {
          status: check.status,
          sequenceNumber: check.sequenceNumber,
          mismatches: check.mismatches,
        }
      } catch {
        return unchecked
      }
    })

  function admit(grantId: string): void {
    const at = now()
    const recent = (admitted.get(grantId) ?? []).filter((time) => at - time < MINUTE_MS)
    if (recent.length >= CALLS_PER_MINUTE) {
      admitted.set(grantId, recent)
      throw new HttpError(
        429,
        'too_many_calls',
        `${grantId} made ${CALLS_PER_MINUTE} calls in the last minute; wait and try again`,
      )
    }
    admitted.set(grantId, [...recent, at])
  }

  async function maxAmountFor(grantId: string): Promise<bigint> {
    const view = await deps.tools.signer.grant(grantId)
    const left = view.terms ? view.terms.budget - view.spent : 0n
    return left > 0n ? left : NO_LIMIT
  }

  async function run(grantId: string, input: ReturnType<typeof parseCall>): Promise<MadeCall> {
    const callId = (deps.newCallId ?? newCallId)()
    const createdAt = new Date(now()).toISOString()
    const shown = {
      callId,
      providerName: input.providerName,
      model: input.model,
      prompt: input.prompt,
    }
    let result: GrantCallResult
    try {
      result = await runCall({
        grantId,
        providerName: input.providerName,
        maxAmount: deps.runCall ? NO_LIMIT : await maxAmountFor(grantId),
        request: {
          ...priceProbe(input.model),
          messages: [{ role: 'user', content: input.prompt }],
        },
      })
    } catch (error) {
      if (error instanceof ToolsError && error.transactionId) {
        await deps.log.append(grantId, {
          ...shown,
          answer: null,
          amount: (error.amount ?? 0n).toString(),
          transactionId: error.transactionId,
          outcome: error.reason,
          receipt: unchecked,
          createdAt,
        })
      }
      throw error
    }
    const receipt = await receiptOf(result.transactionId)
    const kept: KeptCall = {
      ...shown,
      answer: result.answer,
      amount: result.amount.toString(),
      transactionId: result.transactionId,
      outcome: 'answered',
      receipt,
      createdAt,
    }
    await deps.log.append(grantId, kept)
    return {
      callId,
      answer: result.answer,
      amount: kept.amount,
      transactionId: result.transactionId,
      receipt,
    }
  }

  async function refreshed(grantId: string): Promise<KeptCall[]> {
    const calls = await deps.log.list(grantId)
    const updated: KeptCall[] = []
    for (const call of calls) {
      if (call.outcome !== 'answered' || settledReceipts.includes(call.receipt.status)) {
        updated.push(call)
        continue
      }
      const receipt = await receiptOf(call.transactionId)
      if (receipt.status === 'unchecked' || receipt.status === call.receipt.status) {
        updated.push(call)
        continue
      }
      const next = { ...call, receipt }
      await deps.log.replace(grantId, call.callId, next)
      updated.push(next)
    }
    return updated
  }

  return {
    async call(accountId, grantId, body) {
      deps.grants.ownGrant(accountId, grantId)
      const input = parseCall(body)
      if (busy.has(grantId)) {
        throw new HttpError(
          409,
          'call_in_progress',
          `${grantId} is already making a call; wait for it`,
        )
      }
      admit(grantId)
      busy.add(grantId)
      try {
        return await run(grantId, input)
      } finally {
        busy.delete(grantId)
      }
    },
    async list(accountId, grantId) {
      deps.grants.ownGrant(accountId, grantId)
      return { grantId, calls: await refreshed(grantId) }
    },
    refreshed,
    async report(accountId, grantId) {
      const grant = deps.grants.ownGrant(accountId, grantId)
      return renderCallReport(grant, await refreshed(grantId))
    },
  }
}

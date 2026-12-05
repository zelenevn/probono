import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MirrorNodeError, type TopicRead } from '@probono/shared'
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
import { errorMessage, exactFields, HttpError, payloadInvalid } from './errors.ts'
import type { GrantDesk } from './grants.ts'
import { providerAndModel } from './quotes.ts'
import { renderCallReport } from './report.ts'
import { toolsHttpError } from './tool-errors.ts'

export const MAX_PROMPT_LENGTH = 16_000
export const CALLS_PER_MINUTE = 30
export const RECEIPT_GRACE_SECONDS = 60
const MINUTE_MS = 60_000
const settledReceipts: readonly ReceiptState['status'][] = ['matched', 'mismatched']

export type ReceiptReader = (fromSequence: number) => Promise<TopicRead>

export type ReceiptChecker = (
  transactionId: string,
  fromSequence: number,
  read: ReceiptReader,
) => Promise<ReceiptState>

export type CallDeskDeps = {
  grants: Pick<GrantDesk, 'ownGrant'>
  tools: GrantCallDeps
  readReceipts: ReceiptReader
  log: Pick<CallLog, 'list' | 'append' | 'replace'>
  logError?: (line: string) => void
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
  notice?: string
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

const transactionIdForm = /^0\.0\.[0-9]+-[0-9]+-[0-9]+$/
const amountForm = /^[0-9]+$/

async function recordedAmount(recordsDir: string, transactionId: string): Promise<bigint | null> {
  if (!transactionIdForm.test(transactionId)) return null
  try {
    const record = JSON.parse(await readFile(join(recordsDir, `${transactionId}.json`), 'utf8'))
    const amount = record?.amount
    return typeof amount === 'string' && amountForm.test(amount) ? BigInt(amount) : null
  } catch {
    return null
  }
}

const possiblyPaid: Partial<Record<string, string>> = {
  paid_but_no_answer: 'paid_but_no_answer',
  mirror_error: 'payment_unknown',
}

function failedCheck(error: unknown): { reason: string; detail: string } {
  if (error instanceof ToolsError) return { reason: error.reason, detail: error.detail }
  if (error instanceof MirrorNodeError) {
    return { reason: 'mirror_unavailable', detail: errorMessage(error) }
  }
  return { reason: 'receipt_check_failed', detail: errorMessage(error) }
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
  const logError = deps.logError ?? ((line: string) => console.error(line))
  const busy = new Set<string>()
  const admitted = new Map<string, number[]>()
  const runCall = deps.runCall ?? ((input: GrantCallInput) => grantCall(input, deps.tools))
  const receiptOf: ReceiptChecker =
    deps.checkReceipt ??
    (async (transactionId, fromSequence, read) => {
      try {
        const check = await checkReceipt(transactionId, {
          recordsDir: deps.tools.recordsDir,
          readReceipts: read,
          fromSequence,
          now,
        })
        return {
          status: check.status,
          sequenceNumber: check.sequenceNumber,
          mismatches: check.mismatches,
        }
      } catch (error) {
        return { ...unchecked, ...failedCheck(error) }
      }
    })

  function withinGrace(createdAt: string): boolean {
    return now() - Date.parse(createdAt) < RECEIPT_GRACE_SECONDS * 1000
  }

  async function checkedReceipt(
    grantId: string,
    transactionId: string,
    createdAt: string,
    fromSequence: number,
    read: ReceiptReader,
  ): Promise<ReceiptState> {
    const receipt = await receiptOf(transactionId, fromSequence, read)
    if (receipt.reason) {
      logError(
        `grant ${grantId}: the receipt check of transaction ${transactionId} failed: ${receipt.reason}: ${receipt.detail ?? ''}`,
      )
    }
    if (receipt.status === 'missing' && withinGrace(createdAt)) {
      return { ...receipt, status: 'pending' }
    }
    return receipt
  }

  let logEnd = 1
  const tracked: ReceiptReader = async (fromSequence) => {
    const read = await deps.readReceipts(fromSequence)
    logEnd = Math.max(logEnd, read.nextSequence)
    return read
  }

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
    if (!view.terms) {
      throw new HttpError(
        409,
        'grant_has_no_terms',
        `${grantId} has no terms yet: its request is not on the feed, so nothing may be spent`,
      )
    }
    const left = view.terms.budget - view.spent
    if (left <= 0n) {
      throw new HttpError(409, 'budget_spent', `${grantId} has spent its whole budget`)
    }
    return left
  }

  async function keep(grantId: string, call: KeptCall): Promise<boolean> {
    try {
      await deps.log.append(grantId, call)
      return true
    } catch (error) {
      logError(
        `grant ${grantId}: the call with transaction ${call.transactionId} was not saved to the call log: ${errorMessage(error)}`,
      )
      return false
    }
  }

  async function run(grantId: string, input: ReturnType<typeof parseCall>): Promise<MadeCall> {
    const callId = (deps.newCallId ?? newCallId)()
    const createdAt = new Date(now()).toISOString()
    const receiptFrom = logEnd
    const asked = {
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
        maxAmount: await maxAmountFor(grantId),
        request: {
          ...priceProbe(input.model),
          messages: [{ role: 'user', content: input.prompt }],
        },
      })
    } catch (error) {
      if (error instanceof ToolsError && error.transactionId) {
        const mapped = toolsHttpError(error)
        if (mapped.status === 502) {
          logError(
            `grant ${grantId}: transaction ${error.transactionId} ended in ${error.reason} (502): ${error.detail}`,
          )
        }
        const paidAs = possiblyPaid[error.reason]
        const quoted = paidAs
          ? (error.amount ?? (await recordedAmount(deps.tools.recordsDir, error.transactionId)))
          : 0n
        await keep(grantId, {
          ...asked,
          answer: null,
          amount: (quoted ?? 0n).toString(),
          transactionId: error.transactionId,
          outcome: paidAs ?? error.reason,
          receipt: unchecked,
          createdAt,
          receiptFrom,
        })
      }
      throw error
    }
    const receipt = await checkedReceipt(
      grantId,
      result.transactionId,
      createdAt,
      receiptFrom,
      tracked,
    )
    const kept: KeptCall = {
      ...asked,
      answer: result.answer,
      amount: result.amount.toString(),
      transactionId: result.transactionId,
      outcome: 'answered',
      receipt,
      createdAt,
      receiptFrom,
    }
    const saved = await keep(grantId, kept)
    return {
      callId,
      answer: result.answer,
      amount: kept.amount,
      transactionId: result.transactionId,
      receipt,
      ...(saved
        ? {}
        : {
            notice:
              'the call was paid and answered, but could not be saved here: keep this answer, it will not be in the call list or the report',
          }),
    }
  }

  function awaitsReceipt(call: KeptCall): boolean {
    return call.outcome === 'answered' && !settledReceipts.includes(call.receipt.status)
  }

  async function refreshed(grantId: string): Promise<KeptCall[]> {
    const calls = await deps.log.list(grantId)
    const pending = calls.filter(awaitsReceipt)
    if (pending.length === 0) return calls
    const from = Math.min(...pending.map((call) => call.receiptFrom ?? 1))
    let shared: Promise<TopicRead> | undefined
    const once: ReceiptReader = () => {
      shared ??= tracked(from)
      return shared
    }
    const updated: KeptCall[] = []
    for (const call of calls) {
      if (!awaitsReceipt(call)) {
        updated.push(call)
        continue
      }
      const receipt = await checkedReceipt(grantId, call.transactionId, call.createdAt, from, once)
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

  function withoutBookkeeping({ receiptFrom: _from, ...call }: KeptCall): KeptCall {
    return call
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
      return { grantId, calls: (await refreshed(grantId)).map(withoutBookkeeping) }
    },
    refreshed,
    async report(accountId, grantId) {
      const grant = deps.grants.ownGrant(accountId, grantId)
      return renderCallReport(grant, await refreshed(grantId))
    },
  }
}

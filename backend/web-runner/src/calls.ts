import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { MirrorNodeError, reqHash, type TopicRead } from '@probono/shared'
import { type GrantCallInput, type GrantCallResult, priceProbe, ToolsError } from '@probono/tools'
import {
  type AmountBasis,
  CALLS_PER_MINUTE,
  type CallGate,
  type CallLog,
  type Entered,
  type KeptCall,
  type ReceiptState,
} from './call-log.ts'
import { errorMessage, exactFields, HttpError, payloadInvalid } from './errors.ts'
import {
  grantCallWithKeyInMemory,
  type InMemoryGrantCallDeps,
  type PaymentHooks,
} from './grant-call.ts'
import type { GrantIndex } from './grant-index.ts'
import type { GrantDesk } from './grants.ts'
import { providerAndModel } from './quotes.ts'
import { matchReceipt, type PaidFacts } from './receipt-match.ts'
import { renderCallReport } from './report.ts'
import { toolsHttpError } from './tool-errors.ts'

export { CALLS_PER_MINUTE } from './call-log.ts'
export const MAX_PROMPT_LENGTH = 16_000
const settledReceipts: readonly ReceiptState['status'][] = ['matched', 'mismatched']

export type ReceiptReader = (fromSequence: number) => Promise<TopicRead>

export type CheckedCall = Pick<KeptCall, 'transactionId' | 'amount' | 'reqHash' | 'resHash'>

export type ReceiptChecker = (
  call: CheckedCall,
  fromSequence: number,
  read: ReceiptReader,
) => Promise<ReceiptState>

export type CallTools = Omit<InMemoryGrantCallDeps, 'loadKey'>

export type CallDeskDeps = {
  grants: Pick<GrantDesk, 'ownGrant'>
  keys: Pick<GrantIndex, 'loadKey'>
  tools: CallTools
  readReceipts: ReceiptReader
  log: CallLog
  gate: CallGate
  logError?: (line: string) => void
  runCall?: (input: GrantCallInput, hooks?: PaymentHooks) => Promise<GrantCallResult>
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

function recordPath(recordsDir: string, transactionId: string): string | null {
  return transactionIdForm.test(transactionId) ? join(recordsDir, `${transactionId}.json`) : null
}

async function recordedAmount(recordsDir: string, transactionId: string): Promise<bigint | null> {
  const path = recordPath(recordsDir, transactionId)
  if (!path) return null
  try {
    const record = JSON.parse(await readFile(path, 'utf8'))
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
  const runCall =
    deps.runCall ??
    ((input: GrantCallInput, hooks?: PaymentHooks) =>
      grantCallWithKeyInMemory(
        input,
        { ...deps.tools, loadKey: (grantId) => deps.keys.loadKey(grantId) },
        hooks,
      ))
  const receiptOf: ReceiptChecker =
    deps.checkReceipt ??
    (async (call, fromSequence, read) => {
      if (!call.reqHash) {
        return {
          ...unchecked,
          reason: 'request_invalid',
          detail: `no call record for ${call.transactionId}`,
        }
      }
      const paid: PaidFacts = {
        transactionId: call.transactionId,
        reqHash: call.reqHash,
        resHash: call.resHash ?? null,
        amount: call.amount,
      }
      try {
        return matchReceipt(paid, await read(fromSequence))
      } catch (error) {
        return { ...unchecked, ...failedCheck(error) }
      }
    })

  async function checkedReceipt(
    grantId: string,
    call: CheckedCall,
    fromSequence: number,
    read: ReceiptReader,
  ): Promise<ReceiptState> {
    const receipt = await receiptOf(call, fromSequence, read)
    if (receipt.reason) {
      logError(
        `grant ${grantId}: the receipt check of transaction ${call.transactionId} failed: ${receipt.reason}: ${receipt.detail ?? ''}`,
      )
    }
    return receipt
  }

  async function discardRecord(grantId: string, transactionId: string): Promise<void> {
    const path = recordPath(deps.tools.recordsDir, transactionId)
    if (!path) return
    try {
      await rm(path, { force: true })
    } catch (error) {
      logError(
        `grant ${grantId}: the scratch call record of transaction ${transactionId} could not be removed: ${errorMessage(error)}`,
      )
    }
  }

  let logEnd = 1
  const tracked: ReceiptReader = async (fromSequence) => {
    const read = await deps.readReceipts(fromSequence)
    logEnd = Math.max(logEnd, read.nextSequence)
    return read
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
    } catch (error) {
      logError(
        `grant ${grantId}: call ${call.callId} was not saved to the call log, keep these facts to rebuild it: transaction ${call.transactionId}, amount ${call.amount} (${call.amountBasis ?? 'confirmed'}), outcome ${call.outcome}, request hash ${call.reqHash ?? 'unknown'}, response hash ${call.resHash ?? 'none'}; its call record stays at ${recordPath(deps.tools.recordsDir, call.transactionId) ?? 'no path (no transaction)'}: ${errorMessage(error)}`,
      )
      return false
    }
    await discardRecord(grantId, call.transactionId)
    return true
  }

  async function forgetStarted(grantId: string, callId: string): Promise<void> {
    try {
      await deps.log.forget(grantId, callId)
    } catch (error) {
      logError(
        `grant ${grantId}: call ${callId} was not paid, but its started row could not be removed; it shows as payment unknown: ${errorMessage(error)}`,
      )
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
    const request = {
      ...priceProbe(input.model),
      messages: [{ role: 'user' as const, content: input.prompt }],
    }
    const requestHash = reqHash(request)
    let quoted: bigint | null = null
    let started = false
    const hooks: PaymentHooks = {
      async onQuote(amount) {
        quoted = amount
        await deps.log.start(grantId, {
          ...asked,
          answer: null,
          amount: amount.toString(),
          transactionId: '',
          outcome: 'payment_unknown',
          receipt: unchecked,
          createdAt,
          receiptFrom,
          reqHash: requestHash,
          resHash: null,
          amountBasis: 'quoted',
        })
        started = true
      },
      async onSigned(transactionId) {
        await deps.log.signed(grantId, callId, transactionId)
      },
    }
    let result: GrantCallResult
    try {
      result = await runCall(
        {
          grantId,
          providerName: input.providerName,
          maxAmount: await maxAmountFor(grantId),
          request,
        },
        hooks,
      )
    } catch (error) {
      if (!(error instanceof ToolsError && error.transactionId)) {
        if (started) await forgetStarted(grantId, callId)
        throw error
      }
      const mapped = toolsHttpError(error)
      if (mapped.status === 502) {
        logError(
          `grant ${grantId}: transaction ${error.transactionId} ended in ${error.reason} (502): ${error.detail}`,
        )
      }
      const paidAs = possiblyPaid[error.reason]
      let amount = 0n
      let amountBasis: AmountBasis = 'confirmed'
      if (paidAs) {
        const known =
          error.amount ?? (await recordedAmount(deps.tools.recordsDir, error.transactionId))
        if (known !== null) {
          amount = known
          amountBasis = paidAs === 'payment_unknown' ? 'quoted' : 'confirmed'
        } else if (quoted !== null) {
          amount = quoted
          amountBasis = 'quoted'
        } else {
          amountBasis = 'unknown'
          logError(
            `grant ${grantId}: call ${callId}, transaction ${error.transactionId} may be paid, but no amount is known`,
          )
        }
      }
      await keep(grantId, {
        ...asked,
        answer: null,
        amount: amount.toString(),
        transactionId: error.transactionId,
        outcome: paidAs ?? error.reason,
        receipt: unchecked,
        createdAt,
        receiptFrom,
        reqHash: requestHash,
        resHash: null,
        amountBasis,
      })
      throw error
    }
    const paid: CheckedCall = {
      transactionId: result.transactionId,
      amount: result.amount.toString(),
      reqHash: result.reqHash ?? requestHash,
      resHash: result.resHash ?? null,
    }
    const receipt = await checkedReceipt(grantId, paid, receiptFrom, tracked)
    const kept: KeptCall = {
      ...asked,
      answer: result.answer,
      amount: paid.amount,
      transactionId: result.transactionId,
      outcome: 'answered',
      receipt,
      createdAt,
      receiptFrom,
      reqHash: paid.reqHash,
      resHash: paid.resHash,
      amountBasis: 'confirmed',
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
      const receipt = await checkedReceipt(grantId, call, from, once)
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

  function withoutBookkeeping({
    receiptFrom: _from,
    reqHash: _reqHash,
    resHash: _resHash,
    amountBasis: _amountBasis,
    ...call
  }: KeptCall): KeptCall {
    return call
  }

  async function leave(grantId: string, entered: Entered): Promise<void> {
    try {
      await entered.leave()
    } catch (error) {
      logError(
        `grant ${grantId}: its call lock could not be released; it frees itself when its lease runs out: ${errorMessage(error)}`,
      )
    }
  }

  return {
    async call(accountId, grantId, body) {
      await deps.grants.ownGrant(accountId, grantId)
      const input = parseCall(body)
      const entered = await deps.gate.enter(grantId, now())
      if (!entered.entered && entered.reason === 'busy') {
        throw new HttpError(
          409,
          'call_in_progress',
          `${grantId} is already making a call; wait for it`,
        )
      }
      if (!entered.entered) {
        throw new HttpError(
          429,
          'too_many_calls',
          `${grantId} made ${CALLS_PER_MINUTE} calls in the last minute; wait and try again`,
        )
      }
      try {
        return await run(grantId, input)
      } finally {
        await leave(grantId, entered)
      }
    },
    async list(accountId, grantId) {
      await deps.grants.ownGrant(accountId, grantId)
      return { grantId, calls: (await refreshed(grantId)).map(withoutBookkeeping) }
    },
    refreshed,
    async report(accountId, grantId) {
      const grant = await deps.grants.ownGrant(accountId, grantId)
      return renderCallReport(grant, await refreshed(grantId))
    },
  }
}

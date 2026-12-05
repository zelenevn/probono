import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TopicRead } from '@probono/shared'
import { type GrantCallResult, ToolsError } from '@probono/tools'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fakeNames,
  fakeSigner,
  grantView,
  LAB_ACCOUNT,
  LAB_NAME,
  OTHER_ACCOUNT,
  POLICY_KEY_HEX,
  policyKey,
  scratchDir,
} from '../test/support/fakes.ts'
import {
  ENDPOINT,
  fakeGateway,
  PROVIDER_ACCOUNT,
  PROVIDER_NAME,
  policySignedPayment,
  receiptLog,
} from '../test/support/payments.ts'
import { CallLog } from './call-log.ts'
import {
  CALLS_PER_MINUTE,
  type CallDeskDeps,
  createCallDesk,
  MAX_PROMPT_LENGTH,
  RECEIPT_GRACE_SECONDS,
} from './calls.ts'
import { HttpError } from './errors.ts'
import { GrantIndex } from './grant-index.ts'
import { createGrantDesk } from './grants.ts'

let remove: (() => Promise<void>) | undefined

afterEach(async () => {
  await remove?.()
  remove = undefined
})

const names = fakeNames({
  [LAB_NAME]: { account: LAB_ACCOUNT, status: 'active' },
  [PROVIDER_NAME]: { account: PROVIDER_ACCOUNT, status: 'active', endpoint: ENDPOINT },
})

async function world(overrides: Partial<CallDeskDeps> = {}) {
  const scratch = await scratchDir()
  remove = scratch.remove
  const signer = fakeSigner()
  const keysDir = join(scratch.dir, 'grant-keys')
  const grants = createGrantDesk({
    index: await GrantIndex.open(join(scratch.dir, 'grants.json')),
    signer,
    signerGrants: signer.grants,
    resolve: names,
    keysDir,
    policyKeyHex: POLICY_KEY_HEX,
    mirror: { fetch: signer.mirrorFetch },
  })
  const opened = await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
  const second = await grants.open(LAB_ACCOUNT, { labName: LAB_NAME })
  for (const grant of [opened, second]) {
    signer.views.set(
      grant.grantId,
      grantView(grant.grantId, {
        account: grant.accountId,
        state: 'active',
        accepted: 100_000n,
        terms: { budget: 100_000n, fundBy: 1, spendBy: 2 },
      }),
    )
  }
  signer.requestPayment = async (body) => policySignedPayment(body, opened.accountId, policyKey)
  const gateway = fakeGateway()
  let receipts: TopicRead = { messages: [], rejected: [], nextSequence: 1 }
  const reads: number[] = []
  let now = Date.parse('2026-12-05T18:00:00.000Z')
  let ids = 0
  const calls = createCallDesk({
    grants,
    tools: {
      signer,
      keysDir,
      resolve: names,
      policyKey: policyKey.publicKey,
      recordsDir: join(scratch.dir, 'records'),
      fetch: gateway.fetch,
    },
    readReceipts: async (fromSequence) => {
      reads.push(fromSequence)
      return receipts
    },
    log: await CallLog.open(join(scratch.dir, 'calls')),
    now: () => now,
    newCallId: () => `call-${String(++ids).padStart(16, '0')}`,
    ...overrides,
  })
  return {
    calls,
    signer,
    gateway,
    grantId: opened.grantId,
    secondGrantId: second.grantId,
    recordsDir: join(scratch.dir, 'records'),
    reads,
    setReceipts: (read: TopicRead) => {
      receipts = read
    },
    advance: (ms: number) => {
      now += ms
    },
  }
}

const body = { providerName: PROVIDER_NAME, model: 'm-1', prompt: 'Name the only even prime.' }

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof HttpError) return `${error.status} ${error.code}`
    if (error instanceof ToolsError) return `tools ${error.reason} ${error.detail}`
    throw error
  }
  return 'accepted'
}

describe('call desk', () => {
  it('runs one grant-funded call as the lab agent does and keeps it with its receipt', async () => {
    const { calls, gateway, grantId, setReceipts } = await world()
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(made).toEqual({
      callId: 'call-0000000000000001',
      answer: 'Two is the only even prime.',
      amount: '10000',
      transactionId: expect.stringMatching(/^0\.0\.\d+-\d+-\d+$/),
      receipt: { status: 'pending', sequenceNumber: null, mismatches: [] },
    })
    expect([gateway.quoted, gateway.paid]).toEqual([1, 1])
    const request = {
      model: 'm-1',
      template: 'chatml',
      messages: [{ role: 'user' as const, content: body.prompt }],
      seed: 0,
      temperature: 0 as const,
      maxTokens: 256,
    }
    setReceipts(
      receiptLog([{ txId: made.transactionId, request, answer: made.answer, amount: '10000' }]),
    )
    const listed = await calls.list(LAB_ACCOUNT, grantId)
    expect(listed).toEqual({
      grantId,
      calls: [
        {
          callId: made.callId,
          providerName: PROVIDER_NAME,
          model: 'm-1',
          prompt: body.prompt,
          answer: made.answer,
          amount: '10000',
          transactionId: made.transactionId,
          outcome: 'answered',
          receipt: { status: 'matched', sequenceNumber: 1, mismatches: [] },
          createdAt: '2026-12-05T18:00:00.000Z',
        },
      ],
    })
  })

  it('holds a receipt not on the topic yet as pending for the grace period, then as missing, until a read finds it', async () => {
    const { calls, grantId, setReceipts, advance } = await world()
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(made.receipt).toEqual({ status: 'pending', sequenceNumber: null, mismatches: [] })
    advance(RECEIPT_GRACE_SECONDS * 1000 - 1)
    expect((await calls.list(LAB_ACCOUNT, grantId)).calls[0]?.receipt.status).toBe('pending')
    advance(1)
    expect((await calls.list(LAB_ACCOUNT, grantId)).calls[0]?.receipt.status).toBe('missing')
    expect(await calls.report(LAB_ACCOUNT, grantId)).toContain('receipt missing')
    const request = {
      model: 'm-1',
      template: 'chatml',
      messages: [{ role: 'user' as const, content: body.prompt }],
      seed: 0,
      temperature: 0 as const,
      maxTokens: 256,
    }
    setReceipts(
      receiptLog([{ txId: made.transactionId, request, answer: made.answer, amount: '10000' }]),
    )
    expect((await calls.list(LAB_ACCOUNT, grantId)).calls[0]?.receipt).toEqual({
      status: 'matched',
      sequenceNumber: 1,
      mismatches: [],
    })
  })

  it('finds a pending receipt on a later read within the grace period', async () => {
    const { calls, grantId, setReceipts, advance } = await world()
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(await calls.report(LAB_ACCOUNT, grantId)).toContain('receipt pending')
    advance(10_000)
    const request = {
      model: 'm-1',
      template: 'chatml',
      messages: [{ role: 'user' as const, content: body.prompt }],
      seed: 0,
      temperature: 0 as const,
      maxTokens: 256,
    }
    setReceipts(
      receiptLog([{ txId: made.transactionId, request, answer: made.answer, amount: '10000' }]),
    )
    expect((await calls.list(LAB_ACCOUNT, grantId)).calls[0]?.receipt.status).toBe('matched')
  })

  it('passes a signer refusal through with the signer’s reason and keeps no call', async () => {
    const { calls, signer, gateway, grantId } = await world()
    signer.requestPayment = async () => ({ approved: false, reason: 'not_in_plan' })
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe(
      'tools signer_refused not_in_plan',
    )
    expect(gateway.paid).toBe(0)
    expect((await calls.list(LAB_ACCOUNT, grantId)).calls).toEqual([])
  })

  it('refuses a call on another account’s grant and on a grant not opened here', async () => {
    const { calls, grantId } = await world()
    expect(await refusal(calls.call(OTHER_ACCOUNT, grantId, body))).toBe('403 not_your_grant')
    expect(await refusal(calls.list(OTHER_ACCOUNT, grantId))).toBe('403 not_your_grant')
    expect(await refusal(calls.call(LAB_ACCOUNT, 'grant-ffffffffffffffff', body))).toBe(
      '404 unknown_grant',
    )
  })

  it('refuses a malformed body and a prompt over the limit', async () => {
    const { calls, grantId } = await world()
    expect(MAX_PROMPT_LENGTH).toBe(16_000)
    for (const bad of [
      null,
      { ...body, prompt: '' },
      { ...body, prompt: 'x'.repeat(MAX_PROMPT_LENGTH + 1) },
      { ...body, extra: true },
    ]) {
      expect(await refusal(calls.call(LAB_ACCOUNT, grantId, bad))).toBe('400 payload_invalid')
    }
  })

  it(`allows ${CALLS_PER_MINUTE} calls a minute per grant`, async () => {
    const result = { answer: 'a', amount: 1n, transactionId: '0.0.2-1796388464-000000001' }
    const { calls, grantId, advance } = await world({
      runCall: async () => result as GrantCallResult,
      checkReceipt: async () => ({ status: 'missing', sequenceNumber: null, mismatches: [] }),
    })
    for (let at = 0; at < CALLS_PER_MINUTE; at += 1) await calls.call(LAB_ACCOUNT, grantId, body)
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe('429 too_many_calls')
    advance(60_000)
    expect((await calls.call(LAB_ACCOUNT, grantId, body)).answer).toBe('a')
  })

  it('runs one call at a time per grant', async () => {
    let release: () => void = () => undefined
    const { calls, grantId } = await world({
      runCall: () =>
        new Promise((done) => {
          release = () =>
            done({
              answer: 'a',
              amount: 1n,
              transactionId: '0.0.2-1796388464-000000001',
            } as GrantCallResult)
        }),
      checkReceipt: async () => ({ status: 'missing', sequenceNumber: null, mismatches: [] }),
    })
    const first = calls.call(LAB_ACCOUNT, grantId, body)
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe('409 call_in_progress')
    release()
    expect((await first).answer).toBe('a')
    const next = calls.call(LAB_ACCOUNT, grantId, body)
    await new Promise((done) => setTimeout(done, 10))
    release()
    expect((await next).answer).toBe('a')
  })

  it('keeps a call that was paid but not answered, and passes the refusal on', async () => {
    const { calls, grantId } = await world({
      runCall: async () => {
        throw new ToolsError('paid_but_no_answer', 'paid, but no answer: HTTP 500', {
          transactionId: '0.0.2-1796388464-000000009',
          amount: 10_000n,
        })
      },
    })
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe(
      'tools paid_but_no_answer paid, but no answer: HTTP 500',
    )
    const [kept] = (await calls.list(LAB_ACCOUNT, grantId)).calls
    expect(kept).toMatchObject({
      answer: null,
      amount: '10000',
      transactionId: '0.0.2-1796388464-000000009',
      outcome: 'paid_but_no_answer',
      receipt: { status: 'unchecked', sequenceNumber: null, mismatches: [] },
    })
  })

  it('keeps the receipt state when the receipt log cannot be read', async () => {
    const { calls, grantId } = await world({
      readReceipts: async () => {
        throw new ToolsError('mirror_error', 'down')
      },
    })
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(made.receipt.status).toBe('unchecked')
    expect((await calls.list(LAB_ACCOUNT, grantId)).calls[0]?.receipt.status).toBe('unchecked')
  })

  it('builds the report of the account’s own grant from the kept calls', async () => {
    const { calls, grantId } = await world()
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    const page = await calls.report(LAB_ACCOUNT, grantId)
    expect(page).toContain(made.transactionId)
    expect(page).toContain('Name the only even prime.')
    expect(await calls.report(LAB_ACCOUNT, grantId)).toBe(page)
    expect(await refusal(calls.report(OTHER_ACCOUNT, grantId))).toBe('403 not_your_grant')
  })

  it('caps a call at the budget left of the grant', async () => {
    const caps: bigint[] = []
    const { calls, grantId } = await world({
      runCall: async (input) => {
        caps.push(input.maxAmount)
        return {
          answer: 'a',
          amount: 1n,
          transactionId: '0.0.2-1796388464-000000001',
        } as GrantCallResult
      },
      checkReceipt: async () => ({ status: 'missing', sequenceNumber: null, mismatches: [] }),
    })
    await calls.call(LAB_ACCOUNT, grantId, body)
    expect(caps).toEqual([100_000n])
  })

  it('reads the receipt log once per listing, from where it ended before the oldest open call', async () => {
    const { calls, grantId, reads, setReceipts } = await world()
    await calls.call(LAB_ACCOUNT, grantId, body)
    expect(reads).toEqual([1])
    setReceipts({ messages: [], rejected: [], nextSequence: 7 })
    await calls.list(LAB_ACCOUNT, grantId)
    expect(reads).toEqual([1, 1])
    await calls.call(LAB_ACCOUNT, grantId, { ...body, prompt: 'second' })
    expect(reads).toEqual([1, 1, 7])
    await calls.list(LAB_ACCOUNT, grantId)
    expect(reads).toEqual([1, 1, 7, 1])
    const listed = await calls.list(LAB_ACCOUNT, grantId)
    expect(Object.keys(listed.calls[0] ?? {})).not.toContain('receiptFrom')
  })

  it('refuses a call on a grant with no terms or no budget left, without paying', async () => {
    let ran = 0
    const { calls, signer, grantId, gateway } = await world({
      runCall: async () => {
        ran += 1
        return {
          answer: 'a',
          amount: 1n,
          transactionId: '0.0.2-1796388464-000000001',
        } as GrantCallResult
      },
    })
    const view = signer.views.get(grantId)
    if (!view) throw new Error('no view')
    signer.views.set(grantId, { ...view, terms: null })
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe('409 grant_has_no_terms')
    signer.views.set(grantId, {
      ...view,
      spent: 100_000n,
      terms: { budget: 100_000n, fundBy: 1, spendBy: 2 },
    })
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe('409 budget_spent')
    expect([ran, gateway.paid]).toEqual([0, 0])
  })

  it('keeps a paid call with no answer at the quoted amount, so the report counts it', async () => {
    const transactionId = '0.0.7162784-1796388464-000000007'
    const world_ = await world({
      runCall: async () => {
        throw new ToolsError('paid_but_no_answer', 'paid, but no answer: HTTP 400', {
          transactionId,
        })
      },
    })
    await mkdir(world_.recordsDir, { recursive: true })
    await writeFile(
      join(world_.recordsDir, `${transactionId}.json`),
      JSON.stringify({ transactionId, outcome: 'paid_but_no_answer', amount: '10000' }),
    )
    const { calls, grantId } = world_
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe(
      'tools paid_but_no_answer paid, but no answer: HTTP 400',
    )
    const [kept] = (await calls.list(LAB_ACCOUNT, grantId)).calls
    expect(kept).toMatchObject({ amount: '10000', outcome: 'paid_but_no_answer', answer: null })
    expect(await calls.report(LAB_ACCOUNT, grantId)).toContain(
      '<dt>Paid in total</dt><dd>0.01 USDC</dd>',
    )
  })

  it('keeps a payment of unknown fate at the quoted amount and a failed payment at zero', async () => {
    const errors = [
      new ToolsError('mirror_error', 'final state unknown', {
        transactionId: '0.0.7162784-1796388464-000000008',
        amount: 10_000n,
      }),
      new ToolsError('payment_failed', 'provider refused the payment', {
        transactionId: '0.0.7162784-1796388464-000000009',
        amount: 10_000n,
      }),
    ]
    const { calls, grantId } = await world({
      runCall: async () => {
        throw errors.shift()
      },
    })
    await refusal(calls.call(LAB_ACCOUNT, grantId, body))
    await refusal(calls.call(LAB_ACCOUNT, grantId, body))
    const kept = (await calls.list(LAB_ACCOUNT, grantId)).calls
    expect(kept.map((call) => [call.outcome, call.amount])).toEqual([
      ['payment_unknown', '10000'],
      ['payment_failed', '0'],
    ])
  })

  it('returns the answer with a notice when the call log cannot be written, and logs it', async () => {
    const lines: string[] = []
    const scratch = await scratchDir()
    const broken = await CallLog.open(join(scratch.dir, 'calls'))
    broken.append = async () => {
      throw new Error('disk full')
    }
    const { calls, grantId } = await world({ log: broken, logError: (line) => lines.push(line) })
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(made.answer).toBe('Two is the only even prime.')
    expect(made.notice).toContain('could not be saved')
    expect(lines.join('\n')).toContain(grantId)
    expect(lines.join('\n')).toContain(made.transactionId)
    expect(lines.join('\n')).toContain('disk full')
    await scratch.remove()
  })

  it('passes the tools refusal on unchanged when the call log cannot be written', async () => {
    const lines: string[] = []
    const scratch = await scratchDir()
    const broken = await CallLog.open(join(scratch.dir, 'calls'))
    broken.append = async () => {
      throw new Error('disk full')
    }
    const failure = new ToolsError('paid_but_no_answer', 'paid, but no answer', {
      transactionId: '0.0.7162784-1796388464-000000005',
      amount: 10_000n,
    })
    const { calls, grantId } = await world({
      log: broken,
      logError: (line) => lines.push(line),
      runCall: async () => {
        throw failure
      },
    })
    const thrown = await calls.call(LAB_ACCOUNT, grantId, body).catch((error: unknown) => error)
    expect(thrown).toBe(failure)
    expect(lines.join('\n')).toContain('disk full')
    expect(lines.join('\n')).toContain('0.0.7162784-1796388464-000000005')
    await scratch.remove()
  })

  it('logs a failed receipt check and returns it with its reason', async () => {
    const lines: string[] = []
    const { calls, grantId } = await world({
      logError: (line) => lines.push(line),
      readReceipts: async () => {
        throw new ToolsError('mirror_error', 'Mirror Node returned HTTP 503')
      },
    })
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(made.receipt).toEqual({
      status: 'unchecked',
      sequenceNumber: null,
      mismatches: [],
      reason: 'mirror_error',
      detail: 'Mirror Node returned HTTP 503',
    })
    const logged = lines.join('\n')
    expect(logged).toContain(grantId)
    expect(logged).toContain(made.transactionId)
    expect(logged).toContain('mirror_error')
  })

  it('logs every 502 after a payment was signed with the grant and the transaction', async () => {
    const lines: string[] = []
    const errors = [
      new ToolsError('paid_but_no_answer', 'paid, but no answer: HTTP 400', {
        transactionId: '0.0.7162784-1796388464-000000011',
        amount: 10_000n,
      }),
      new ToolsError('signer_refused', 'not_in_plan'),
    ]
    const { calls, grantId } = await world({
      logError: (line) => lines.push(line),
      runCall: async () => {
        throw errors.shift()
      },
    })
    await refusal(calls.call(LAB_ACCOUNT, grantId, body))
    await refusal(calls.call(LAB_ACCOUNT, grantId, body))
    expect(lines).toEqual([
      `grant ${grantId}: transaction 0.0.7162784-1796388464-000000011 ended in paid_but_no_answer (502): paid, but no answer: HTTP 400`,
    ])
  })

  it('releases the grant’s lock after a failed call', async () => {
    let fail = true
    const { calls, grantId } = await world({
      runCall: async () => {
        if (fail) throw new ToolsError('signer_refused', 'not_in_plan')
        return {
          answer: 'a',
          amount: 1n,
          transactionId: '0.0.2-1796388464-000000001',
        } as GrantCallResult
      },
      checkReceipt: async () => ({ status: 'missing', sequenceNumber: null, mismatches: [] }),
    })
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe(
      'tools signer_refused not_in_plan',
    )
    fail = false
    expect((await calls.call(LAB_ACCOUNT, grantId, body)).answer).toBe('a')
  })

  it('holds the lock and the rate limit per grant', async () => {
    let release: () => void = () => undefined
    const result = { answer: 'a', amount: 1n, transactionId: '0.0.2-1796388464-000000001' }
    const { calls, grantId, secondGrantId } = await world({
      runCall: (input) =>
        input.grantId === grantId && input.request.messages[0]?.content === 'hold'
          ? new Promise((done) => {
              release = () => done(result as GrantCallResult)
            })
          : Promise.resolve(result as GrantCallResult),
      checkReceipt: async () => ({ status: 'missing', sequenceNumber: null, mismatches: [] }),
    })
    const held = calls.call(LAB_ACCOUNT, grantId, { ...body, prompt: 'hold' })
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe('409 call_in_progress')
    expect((await calls.call(LAB_ACCOUNT, secondGrantId, body)).answer).toBe('a')
    release()
    await held
    for (let at = 1; at < CALLS_PER_MINUTE; at += 1) await calls.call(LAB_ACCOUNT, grantId, body)
    expect(await refusal(calls.call(LAB_ACCOUNT, grantId, body))).toBe('429 too_many_calls')
    expect((await calls.call(LAB_ACCOUNT, secondGrantId, body)).answer).toBe('a')
  })
})

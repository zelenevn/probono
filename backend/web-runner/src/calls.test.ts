import { mkdir, readdir, writeFile } from 'node:fs/promises'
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
import { memoryCallGate, memoryCallLog, memoryGrantIndex } from '../test/support/memory-stores.ts'
import {
  ENDPOINT,
  fakeGateway,
  PROVIDER_ACCOUNT,
  PROVIDER_NAME,
  policySignedPayment,
  receiptLog,
} from '../test/support/payments.ts'
import { CALLS_PER_MINUTE, type CallDeskDeps, createCallDesk, MAX_PROMPT_LENGTH } from './calls.ts'
import { HttpError } from './errors.ts'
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
  const index = memoryGrantIndex()
  const grants = createGrantDesk({
    index,
    signer,
    signerGrants: signer.grants,
    resolve: names,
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
  const log = overrides.log ?? memoryCallLog()
  const gate = overrides.gate ?? memoryCallGate()
  const calls = createCallDesk({
    grants,
    keys: index,
    tools: {
      signer,
      resolve: names,
      policyKey: policyKey.publicKey,
      recordsDir: join(scratch.dir, 'records'),
      fetch: gateway.fetch,
    },
    readReceipts: async (fromSequence) => {
      reads.push(fromSequence)
      return receipts
    },
    log,
    gate,
    now: () => now,
    newCallId: () => `call-${String(++ids).padStart(16, '0')}`,
    ...overrides,
  })
  return {
    calls,
    log,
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
      receipt: { status: 'missing', sequenceNumber: null, mismatches: [] },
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
    const broken = memoryCallLog()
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
  })

  it('passes the tools refusal on unchanged when the call log cannot be written', async () => {
    const lines: string[] = []
    const broken = memoryCallLog()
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

  it('leaves no call record behind in the scratch folder once the call is kept', async () => {
    const { calls, grantId, recordsDir } = await world()
    await calls.call(LAB_ACCOUNT, grantId, body)
    expect(await readdir(recordsDir)).toEqual([])
  })

  it('signs with the grant key from the store, with no key file anywhere', async () => {
    const { calls, grantId, recordsDir } = await world()
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(made.answer).toBe('Two is the only even prime.')
    expect(await readdir(join(recordsDir, '..'))).toEqual(['records'])
  })

  it('answers with a 500, not a refusal of the lab, when the grant key cannot be read', async () => {
    const { calls, grantId, gateway } = await world({
      keys: {
        loadKey: async () => {
          throw new Error('the database does not answer')
        },
      },
    })
    await expect(calls.call(LAB_ACCOUNT, grantId, body)).rejects.toThrow(
      'the database does not answer',
    )
    expect(gateway.paid).toBe(0)
  })

  it('records the call as started, at the quoted amount, before the signer is asked', async () => {
    const { calls, log, signer, grantId } = await world()
    const original = signer.requestPayment
    const seen: unknown[] = []
    signer.requestPayment = async (body, signature) => {
      seen.push(...(await log.list(grantId)))
      return original(body, signature)
    }
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(seen).toEqual([
      expect.objectContaining({
        callId: made.callId,
        amount: '10000',
        outcome: 'payment_unknown',
        answer: null,
        amountBasis: 'quoted',
        reqHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    ])
    const [kept] = await log.list(grantId)
    expect(kept).toMatchObject({ outcome: 'answered', amountBasis: 'confirmed' })
  })

  it('shows a call left started by a crash as payment unknown at the quoted amount, lease or not', async () => {
    const transactionId = '0.0.7162784-1796388464-000000021'
    const first = await world({
      runCall: async (_input, hooks) => {
        await hooks?.onQuote(10_000n)
        await hooks?.onSigned(transactionId)
        return new Promise<GrantCallResult>(() => undefined)
      },
    })
    void first.calls.call(LAB_ACCOUNT, first.grantId, body)
    await new Promise((done) => setTimeout(done, 10))
    const restarted = createCallDesk({
      grants: {
        ownGrant: async (_account, grantId) => ({
          grantId,
          accountId: '0.0.9001',
          labAccountId: LAB_ACCOUNT,
          labName: LAB_NAME,
          transactionId: null,
          openedAt: '2026-12-05T18:00:00.000Z',
        }),
      },
      keys: { loadKey: async () => ({}) as never },
      tools: {} as never,
      readReceipts: async () => ({ messages: [], rejected: [], nextSequence: 1 }),
      log: first.log,
      gate: memoryCallGate(),
    })
    const listed = await restarted.list(LAB_ACCOUNT, first.grantId)
    expect(listed.calls).toEqual([
      expect.objectContaining({
        amount: '10000',
        outcome: 'payment_unknown',
        transactionId,
        answer: null,
      }),
    ])
    expect(await restarted.report(LAB_ACCOUNT, first.grantId)).toContain(
      '<dt>Paid in total</dt><dd>0.01 USDC</dd>',
    )
  })

  it('keeps the scratch record and logs the call when the call log cannot be written', async () => {
    const lines: string[] = []
    const broken = memoryCallLog()
    broken.append = async () => {
      throw new Error('disk full')
    }
    const { calls, grantId, recordsDir } = await world({
      log: broken,
      logError: (line) => lines.push(line),
    })
    const made = await calls.call(LAB_ACCOUNT, grantId, body)
    expect(await readdir(recordsDir)).toEqual([`${made.transactionId}.json`])
    const logged = lines.join('\n')
    expect(logged).toContain(
      `its call record stays at ${join(recordsDir, `${made.transactionId}.json`)}`,
    )
    for (const part of [grantId, made.callId, made.transactionId, '10000', 'answered']) {
      expect(logged).toContain(part)
    }
    expect(logged).toMatch(/request hash [0-9a-f]{64}/)
    expect(logged).toMatch(/response hash [0-9a-f]{64}/)
  })

  it('keeps a possibly paid call with no readable record at the quoted amount, marked as quoted', async () => {
    const transactionId = '0.0.7162784-1796388464-000000022'
    const { calls, log, grantId } = await world({
      runCall: async (_input, hooks) => {
        await hooks?.onQuote(10_000n)
        await hooks?.onSigned(transactionId)
        throw new ToolsError('paid_but_no_answer', 'paid, but no answer: HTTP 500', {
          transactionId,
        })
      },
    })
    await refusal(calls.call(LAB_ACCOUNT, grantId, body))
    const [kept] = await log.list(grantId)
    expect(kept).toMatchObject({
      amount: '10000',
      amountBasis: 'quoted',
      outcome: 'paid_but_no_answer',
      transactionId,
    })
    expect(await log.list(grantId)).toHaveLength(1)
  })
})

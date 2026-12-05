import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scratchDir } from '../test/support/fakes.ts'
import { CallLog, type KeptCall } from './call-log.ts'

let remove: (() => Promise<void>) | undefined

afterEach(async () => {
  await remove?.()
  remove = undefined
})

const kept: KeptCall = {
  callId: 'call-0000000000000001',
  providerName: 'gw.providers.probono.eth',
  model: 'm-1',
  prompt: 'p',
  answer: 'a',
  amount: '1',
  transactionId: '0.0.2-1796388464-000000001',
  outcome: 'answered',
  receipt: { status: 'missing', sequenceNumber: null, mismatches: [] },
  createdAt: '2026-12-05T18:00:00.000Z',
}

describe('CallLog', () => {
  it('keeps the calls of each grant in its own file, oldest first', async () => {
    const scratch = await scratchDir()
    remove = scratch.remove
    const log = await CallLog.open(join(scratch.dir, 'calls'))
    await log.append('grant-0000000000000001', kept)
    await log.append('grant-0000000000000001', { ...kept, callId: 'call-0000000000000002' })
    await log.replace('grant-0000000000000001', 'call-0000000000000001', {
      ...kept,
      receipt: { status: 'matched', sequenceNumber: 4, mismatches: [] },
    })
    const reopened = await CallLog.open(join(scratch.dir, 'calls'))
    const calls = await reopened.list('grant-0000000000000001')
    expect(calls.map((call) => [call.callId, call.receipt.status])).toEqual([
      ['call-0000000000000001', 'matched'],
      ['call-0000000000000002', 'missing'],
    ])
    expect(await reopened.list('grant-0000000000000002')).toEqual([])
  })
})

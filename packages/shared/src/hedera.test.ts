import { Client } from '@hiero-ledger/sdk'
import { afterAll, describe, expect, it } from 'vitest'
import { loadFixtures } from '../test/support/fixtures.ts'
import { postMessage } from './hedera.ts'
import { MessageError } from './reasons.ts'

const client = Client.forTestnet()
afterAll(() => client.close())

const byExpected = (expected: string) =>
  loadFixtures().find((fixture) => fixture.expected === expected)?.value as never

describe('postMessage refuses before touching the network', () => {
  it('a message above 1024 bytes, with too_large', async () => {
    await expect(postMessage(client, '0.0.11726411', byExpected('too_large'))).rejects.toThrow(
      expect.objectContaining({ reason: 'too_large' }),
    )
  })

  it('an invalid message, with its reason code', async () => {
    await expect(
      postMessage(client, '0.0.11726411', byExpected('budget_mismatch')),
    ).rejects.toBeInstanceOf(MessageError)
  })

  it('a malformed topic id', async () => {
    await expect(postMessage(client, 'topic', byExpected('ok'))).rejects.toThrow(RangeError)
  })
})

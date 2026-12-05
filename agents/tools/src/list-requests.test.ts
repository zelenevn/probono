import type { GrantRequest, Message, TopicRead } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { LAB_ACCOUNT } from '../test/support/grant-payments.ts'
import { ToolsError } from './errors.ts'
import { type ListRequestsDeps, listRequests } from './list-requests.ts'
import { type GrantView, SignerAnswerError } from './signer-client.ts'

function request(grantId: string, account: string, budget = '20000'): GrantRequest {
  return {
    v: 1,
    type: 'grant.request',
    grantId,
    lab: 'lab-a.probono.eth',
    title: 'Protein folding baseline runs',
    specUri: 'https://example.org/specs/p.md',
    specHash: 'a1'.repeat(32),
    plan: [{ provider: 'node-1.probono.eth', model: 'm', calls: 2, unitPrice: '10000' }],
    budget,
    fundBy: 1_796_400_000,
    spendBy: 1_797_000_000,
    account,
  }
}

function entry(sequenceNumber: number, message: Message, payer = LAB_ACCOUNT) {
  return { sequenceNumber, consensusTimestamp: `${sequenceNumber}.000000001`, payer, message }
}

function view(grantId: string, overrides: Partial<GrantView> = {}): GrantView {
  return {
    grantId,
    account: '0.0.5005',
    state: 'open',
    accepted: 5_000n,
    spent: 0n,
    terms: { budget: 20_000n, fundBy: 1_796_400_000, spendBy: 1_797_000_000 },
    ...overrides,
  }
}

const feed: TopicRead = {
  messages: [
    entry(4, request('grant-aaaaaaaaaaaaaaaa', '0.0.5005')),
    entry(5, {
      v: 1,
      type: 'grant.result',
      grantId: 'grant-aaaaaaaaaaaaaaaa',
      resultUri: 'https://example.org/r.json',
      resultHash: 'b2'.repeat(32),
    }),
    entry(6, request('grant-bbbbbbbbbbbbbbbb', '0.0.6006')),
    entry(7, request('grant-cccccccccccccccc', '0.0.7007')),
  ],
  rejected: [],
  nextSequence: 8,
}

function deps(overrides: Partial<ListRequestsDeps> = {}): ListRequestsDeps & { reads: number[] } {
  const reads: number[] = []
  return {
    reads,
    readFeed: async (fromSequence) => {
      reads.push(fromSequence)
      return feed
    },
    grant: async (grantId) => {
      if (grantId === 'grant-bbbbbbbbbbbbbbbb') {
        return view(grantId, { state: 'active', accepted: 20_000n })
      }
      if (grantId === 'grant-cccccccccccccccc') {
        throw new SignerAnswerError(404, `GET /grants/${grantId} answered 404 unknown_grant`)
      }
      return view(grantId)
    },
    ...overrides,
  }
}

describe('listRequests', () => {
  it('reads grant.request messages after the given sequence number', async () => {
    const run = deps()
    const listing = await listRequests(3, run)
    expect(run.reads).toEqual([4])
    expect(listing.nextSequence).toBe(8)
    expect(listing.requests.map((item) => item.sequenceNumber)).toEqual([4, 6, 7])
    expect(listing.requests[0]).toMatchObject({
      payer: LAB_ACCOUNT,
      consensusTimestamp: '4.000000001',
    })
  })

  it('adds the state and the funding gap of an open grant', async () => {
    const [first] = (await listRequests(3, deps())).requests
    expect(first?.view?.state).toBe('open')
    expect(first?.gap).toBe(15_000n)
  })

  it('reports no gap for a grant that is no longer open', async () => {
    const second = (await listRequests(3, deps())).requests[1]
    expect(second?.view?.state).toBe('active')
    expect(second?.gap).toBe(0n)
  })

  it('marks a grant the signer does not know instead of failing the listing', async () => {
    const third = (await listRequests(3, deps())).requests[2]
    expect(third?.view).toBeNull()
    expect(third?.gap).toBe(0n)
    expect(third?.note).toContain('unknown to the policy signer')
  })

  it('notes when the signer holds other terms than this message', async () => {
    const run = deps({
      grant: async (grantId) => view(grantId, { terms: { budget: 99n, fundBy: 1, spendBy: 2 } }),
    })
    const [first] = (await listRequests(3, run)).requests
    expect(first?.note).toContain('other terms')
    expect(first?.gap).toBe(0n)
  })

  it('fails the whole listing when the signer cannot be reached', async () => {
    const run = deps({
      grant: async () => {
        throw new ToolsError('signer_unreachable', 'connection refused')
      },
    })
    await expect(listRequests(3, run)).rejects.toMatchObject({ reason: 'signer_unreachable' })
  })

  it('refuses a sequence number that is not a whole number', async () => {
    await expect(listRequests(-1, deps())).rejects.toMatchObject({ reason: 'request_invalid' })
  })
})

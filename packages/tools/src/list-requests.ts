import type { GrantRequest, TopicMessage, TopicRead } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { type GrantView, SignerAnswerError, type SignerClient } from './signer-client.ts'

export type ListedRequest = {
  sequenceNumber: number
  consensusTimestamp: string
  payer: string
  request: GrantRequest
  view: GrantView | null
  gap: bigint
  note: string | null
}

export type Listing = { requests: ListedRequest[]; nextSequence: number }

export type GrantReader = Pick<SignerClient, 'grant'>

export type ListRequestsDeps = GrantReader & {
  readFeed: (fromSequence: number) => Promise<TopicRead>
}

export type RequestEntry = TopicMessage & { message: GrantRequest }

export function isGrantRequest(entry: TopicMessage): entry is RequestEntry {
  return entry.message.type === 'grant.request'
}

async function viewOf(grantId: string, deps: GrantReader): Promise<GrantView | null> {
  try {
    return await deps.grant(grantId)
  } catch (error) {
    if (error instanceof SignerAnswerError && error.status === 404) return null
    throw error
  }
}

function sameTerms(request: GrantRequest, view: GrantView): boolean {
  return (
    view.account === request.account &&
    view.terms !== null &&
    view.terms.budget === BigInt(request.budget) &&
    view.terms.fundBy === request.fundBy &&
    view.terms.spendBy === request.spendBy
  )
}

export function fundingGap(request: GrantRequest, view: GrantView | null): bigint {
  if (!view?.terms || view.state !== 'open' || !sameTerms(request, view)) return 0n
  const gap = view.terms.budget - view.accepted
  return gap > 0n ? gap : 0n
}

function noteOn(request: GrantRequest, view: GrantView | null): string | null {
  if (!view) return 'unknown to the policy signer'
  if (!sameTerms(request, view)) return 'the policy signer holds other terms for this grant'
  return null
}

export async function describeRequest(
  entry: RequestEntry,
  deps: GrantReader,
): Promise<ListedRequest> {
  const request = entry.message
  const view = await viewOf(request.grantId, deps)
  return {
    sequenceNumber: entry.sequenceNumber,
    consensusTimestamp: entry.consensusTimestamp,
    payer: entry.payer,
    request,
    view,
    gap: fundingGap(request, view),
    note: noteOn(request, view),
  }
}

export async function listRequests(
  afterSequence: number,
  deps: ListRequestsDeps,
): Promise<Listing> {
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new ToolsError('request_invalid', `${afterSequence} is not a sequence number`)
  }
  const feed = await deps.readFeed(afterSequence + 1)
  const requests: ListedRequest[] = []
  for (const entry of feed.messages.filter(isGrantRequest)) {
    requests.push(await describeRequest(entry, deps))
  }
  return { requests, nextSequence: feed.nextSequence }
}

export async function findRequest(
  grantId: string,
  readFeed: (fromSequence: number) => Promise<TopicRead>,
): Promise<RequestEntry> {
  const feed = await readFeed(1)
  const entry = feed.messages
    .filter(isGrantRequest)
    .find((candidate) => candidate.message.grantId === grantId)
  if (!entry) throw new ToolsError('request_invalid', `no grant.request for ${grantId} on the feed`)
  return entry
}

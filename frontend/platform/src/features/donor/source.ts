import type { QueryClient } from '@tanstack/react-query'
import { env } from '../../integrations/env'
import { probono } from '../../integrations/probono'
import { decodeTreasury } from '../decisions/messages'
import { decodeTopic, isType } from '../grants/messages'
import { ensAccounts, readTopic } from '../grants/source'
import { type DonorActivity, deriveDonorActivity } from './activity'
import { SAMPLE_DONOR } from './fixtures'
import { sampleDonorActivity } from './sample'

/**
 * The donor page's only read of the request feed. There is no donor endpoint: the donor's
 * grant.funding and treasury.decision messages are read from HCS through the Mirror Node, and the
 * donor's account from ENS; activity.ts decides which messages count. With VITE_MOCKS=1 the
 * sample donor name returns sample messages run through the same rules.
 */
/** The sample wallet's own donor name (applications/mocks.ts) shows the sample agent's activity too. */
const SAMPLE_NAMES = new Set([SAMPLE_DONOR, 'northwind.donors.probono.eth'])

export async function fetchDonorActivity(
  client: QueryClient,
  donor: string,
  signal?: AbortSignal,
): Promise<DonorActivity> {
  if (env.mocks && SAMPLE_NAMES.has(donor)) return sampleDonorActivity()
  const topic = probono.topics.requests.id
  const raw = await readTopic(topic, signal)
  const { messages } = decodeTopic(topic, raw, ['grant.request', 'grant.funding'])
  const treasury = decodeTreasury(topic, raw)
  const ens = await ensAccounts(client, [donor])
  return deriveDonorActivity({
    donor,
    accounts: ens?.accounts ?? new Map(),
    fundings: messages.filter(isType('grant.funding')),
    requests: messages.filter(isType('grant.request')),
    decisions: treasury.decisions,
  })
}

import type { QueryClient } from '@tanstack/react-query'
import { env } from '../../integrations/env'
import { loadConfig, platformApiConfigured } from '../../integrations/platform'
import { mocksReady } from '../../mocks/ready'
import { ensAccounts, fetchGrantList } from '../grants/source'
import { fetchSignerGrant } from './signer'
import { deriveLabUsage, type LabUsage, type SignerRead } from './usage'

export type LabUsagePage = LabUsage & {
  /** Why the signer's figures are missing for every grant, when they are. */
  signerProblem: string | null
  /** Set when the grant list had to fall back to samples (VITE_MOCKS=1). */
  liveError: string | null
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

async function signerUrl(): Promise<{ url: string | null; problem: string | null }> {
  if (!platformApiConfigured())
    return {
      url: null,
      problem: 'The platform API is not configured, so the policy signer is unknown.',
    }
  try {
    const config = await loadConfig()
    return { url: config.policySigner.url, problem: null }
  } catch (err) {
    return { url: null, problem: `The platform configuration could not be read: ${message(err)}` }
  }
}

/**
 * The lab page's only read. There is no lab usage endpoint: the lab's grants come from the grant
 * list (request feed and ledger), and each grant's figures from the policy signer's
 * GET /grants/{id} when it answers. Provider names in the plans are resolved in ENS to attribute
 * payments; a failed ENS read falls back to unit prices.
 */
export async function fetchLabUsage(
  client: QueryClient,
  lab: string,
  signal?: AbortSignal,
): Promise<LabUsagePage> {
  // The sample signer and /config are answered by MSW (VITE_MOCKS=1): wait for it.
  await mocksReady
  const [list, signer] = await Promise.all([fetchGrantList(client, signal), signerUrl()])
  const mine = list.grants.filter((g) => g.lab.ensName === lab)

  let reads: Map<string, SignerRead> | null = null
  let signerProblem = signer.problem
  if (signer.url !== null && mine.length > 0) {
    const url = signer.url
    const settled = await Promise.allSettled(mine.map((g) => fetchSignerGrant(url, g.id, signal)))
    reads = new Map(
      settled.map((r, i): [string, SignerRead] => [
        mine[i]?.id ?? '',
        r.status === 'rejected'
          ? { kind: 'error', message: message(r.reason) }
          : r.value === null
            ? { kind: 'unknown' }
            : { kind: 'ok', grant: r.value },
      ]),
    )
    const failed = [...reads.values()].filter((r) => r.kind === 'error')
    if (failed.length === reads.size && failed[0]?.kind === 'error')
      signerProblem = `The policy signer did not answer: ${failed[0].message}`
  }

  const providers = new Set<string>()
  for (const r of reads?.values() ?? [])
    if (r.kind === 'ok') for (const l of r.grant.terms?.plan ?? []) providers.add(l.provider)
  const providerAccounts = new Map<string, string | null>()
  try {
    const ens = await ensAccounts(client, [...providers].sort())
    for (const [name, account] of ens?.accounts ?? []) providerAccounts.set(name, account)
  } catch {
    // Unit prices still attribute most payments.
  }
  // Sample provider names are not in ENS: take their accounts from the sample grants.
  if (env.mocks && mine.some((g) => g.sample)) {
    const { sampleGrantDetail } = await import('../grants/fixtures')
    for (const g of mine)
      for (const l of (g.sample ? sampleGrantDetail(g.id)?.plan.lines : undefined) ?? [])
        if (!providerAccounts.get(l.provider.ensName))
          providerAccounts.set(l.provider.ensName, l.provider.account)
  }

  return {
    ...deriveLabUsage({ lab, grants: list.grants, signer: reads, providerAccounts }),
    signerProblem,
    liveError: list.liveError,
  }
}

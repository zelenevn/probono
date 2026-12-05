import { defsSchema, type GrantRequest, type InferenceRequest } from '@probono/shared'
import {
  type CheckName,
  type Mandate,
  type NameResolver,
  type Quote,
  quoteProvider,
  ToolsError,
  type Verification,
  verifyRequest,
} from '@probono/tools'
import type { Feed } from './feed.ts'
import { HttpError } from './http.ts'
import type { PolicyKeySource } from './policy-key.ts'
import type { Route } from './server.ts'
import { UpstreamError } from './upstream.ts'

export type Subject = { sequenceNumber: number; payer: string; request: GrantRequest }

export type Verify = (subject: Subject) => Promise<Verification>

export type VerificationDeps = {
  feed: Feed
  verify: Verify
  now?: () => number
  keepMs?: number
}

type QuoteFn = (endpoint: string | URL, request: InferenceRequest) => Promise<Quote>

export type ToolsVerifierDeps = {
  resolve: NameResolver
  policyKey: PolicyKeySource
  quote?: QuoteFn
  fetch?: typeof fetch
  mirrorNodeUrl?: string
}

const KEEP_MS = 30_000
const providerReads: ReadonlySet<string> = new Set(['provider_unreachable', 'provider_error'])
const grantIdPattern = new RegExp(defsSchema.$defs.id.pattern)
const noMandate: Mandate = { maxPerGrant: 1n, maxSharePercent: 100, totalBudget: 1n }
const checkIds: Array<[string, CheckName]> = [
  ['lab', 'labName'],
  ['grantKey', 'accountKey'],
  ['providers', 'providers'],
  ['budget', 'budget'],
]

function providerQuote(inner: QuoteFn): QuoteFn {
  return async (endpoint, request) => {
    try {
      return await inner(endpoint, request)
    } catch (error) {
      if (error instanceof ToolsError && providerReads.has(error.reason)) {
        throw new UpstreamError('provider_unavailable', error.message, { cause: error })
      }
      throw error
    }
  }
}

export function toolsVerifier(deps: ToolsVerifierDeps): Verify {
  const quote = providerQuote(
    deps.quote ?? ((endpoint, request) => quoteProvider(endpoint, request)),
  )
  return async (subject) => {
    const policyKeyHex = await deps.policyKey()
    if (policyKeyHex === null) {
      throw new UpstreamError('signer_unavailable', 'the policy signer did not give its policy key')
    }
    try {
      return await verifyRequest(subject, {
        resolve: deps.resolve,
        quote,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.mirrorNodeUrl ? { mirrorNodeUrl: deps.mirrorNodeUrl } : {}),
        policyKeyHex,
        mandate: noMandate,
        donations: [],
      })
    } catch (error) {
      if (error instanceof ToolsError && error.reason === 'mirror_error') {
        throw new UpstreamError('mirror_unavailable', error.message, { cause: error })
      }
      if (error instanceof ToolsError && error.reason === 'resolver_failed') {
        throw new UpstreamError('ens_unavailable', error.message, { cause: error })
      }
      throw error
    }
  }
}

function view(grantId: string, verification: Verification, now: number) {
  const checks = checkIds.map(([id, name]) => {
    const check = verification.checks[name]
    return { id, result: check.ok ? 'pass' : 'fail', detail: check.reason }
  })
  return {
    grantId,
    passed: checks.every((check) => check.result === 'pass'),
    checkedAt: new Date(now).toISOString(),
    checks,
  }
}

type Kept = { answer: Promise<ReturnType<typeof view>>; until: number }

export function verificationRoutes(deps: VerificationDeps): Route[] {
  const now = deps.now ?? Date.now
  const keepMs = deps.keepMs ?? KEEP_MS
  const kept = new Map<string, Kept>()

  const check = async (grantId: string) => {
    const entry = (await deps.feed.messages()).find(
      (candidate) =>
        candidate.message.type === 'grant.request' && candidate.message.grantId === grantId,
    )
    if (!entry) throw new HttpError(404, 'unknown_grant', `the feed has no request for ${grantId}`)
    const verification = await deps.verify({
      sequenceNumber: entry.sequenceNumber,
      payer: entry.payer,
      request: entry.message as GrantRequest,
    })
    return view(grantId, verification, now())
  }

  return [
    {
      method: 'GET',
      pattern: /^\/requests\/([^/]+)\/verification$/,
      access: 'public',
      handle: async ({ params }) => {
        const grantId = params[0] ?? ''
        if (!grantIdPattern.test(grantId)) {
          throw new HttpError(404, 'unknown_grant', `${grantId} is not a grant ID`)
        }
        const at = now()
        for (const [id, entry] of kept) if (entry.until <= at) kept.delete(id)
        let entry = kept.get(grantId)
        if (!entry) {
          entry = { answer: check(grantId), until: at + keepMs }
          kept.set(grantId, entry)
          const stored = entry
          stored.answer.catch(() => {
            if (kept.get(grantId) === stored) kept.delete(grantId)
          })
        }
        return { status: 200, body: await entry.answer }
      },
    },
  ]
}

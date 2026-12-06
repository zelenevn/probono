import { z } from 'zod'
import {
  type PlatformConfig,
  platformUrl,
  ServiceError,
  serviceJson,
} from '../../integrations/platform'
import { fetchSignerGrant as fetchSigner } from '../../integrations/signer'
import { pageDomain, type SignedBody, uploadMessage } from '../../shared/signing/message'
import type { Wallet } from '../../shared/wallet/types'
import { MAX_UPLOAD_BYTES, toBase64 } from './plan'

// Every request of the lab workspace: the web runner (session, quotes, grants, calls, report),
// the policy signer (grant state) and the platform API (lab name, spec and report uploads).
// Answers are validated here; the screens only see parsed shapes or a ServiceError.

const account = z.string().regex(/^0\.0\.\d+$/)
const amount = z.string().regex(/^\d+$/)
const base = (url: string) => url.replace(/\/$/, '')
export const runnerUrl = (config: PlatformConfig, path: string) =>
  `${base(config.webRunner.url)}${path}`

// ---------- Lab name (platform API applications) ----------

const applicationList = z.object({
  applications: z.array(
    z.object({
      id: z.string(),
      role: z.string(),
      status: z.string(),
      ensName: z.string().nullable().optional(),
    }),
  ),
})
const application = z.object({
  id: z.string(),
  role: z.string(),
  status: z.string(),
  ensName: z.string().nullable(),
  agentAccount: account,
})
export type LabApplication = z.infer<typeof application>

/** Lab applications of this account that have an issued name, newest first. */
export async function fetchIssuedLabs(
  accountId: string,
  signal?: AbortSignal,
): Promise<LabApplication[]> {
  const list = await serviceJson(
    platformUrl(`/applications?account=${encodeURIComponent(accountId)}`),
    applicationList,
    { signal },
  )
  const issued = list.applications.filter((a) => a.role === 'lab' && a.status === 'name_issued')
  return Promise.all(
    issued.map((a) =>
      serviceJson(platformUrl(`/applications/${encodeURIComponent(a.id)}`), application, {
        signal,
      }),
    ),
  )
}

// ---------- Web runner ----------

export const runnerSession = z.object({
  token: z.string().min(1),
  accountId: account,
  expiresAt: z.string(),
})
export type RunnerSession = z.infer<typeof runnerSession>

export const createSession = (config: PlatformConfig, body: SignedBody) =>
  serviceJson(runnerUrl(config, '/session'), runnerSession, { body })

const quote = z.object({
  providerName: z.string(),
  model: z.string(),
  unitPrice: amount,
  payTo: z.string(),
  maxOutputTokens: z.number().int().nonnegative(),
})
export type Quote = z.infer<typeof quote>

export const fetchQuote = (
  config: PlatformConfig,
  token: string,
  body: { providerName: string; model: string },
  signal?: AbortSignal,
) => serviceJson(runnerUrl(config, '/quotes'), quote, { body, token, signal })

const opened = z.object({ grantId: z.string(), accountId: account, transactionId: z.string() })
export type OpenedGrant = z.infer<typeof opened>

export const openGrant = (config: PlatformConfig, token: string, labName: string) =>
  serviceJson(runnerUrl(config, '/grants'), opened, { body: { labName }, token })

const runnerGrant = z.looseObject({
  grantId: z.string(),
  accountId: account,
  state: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
})
export type RunnerGrant = z.infer<typeof runnerGrant>
/** The contract names the content, not the envelope: accept `{ grants: [...] }` or a bare list. */
const runnerGrants = z.union([
  z.object({ grants: z.array(runnerGrant) }).transform((v) => v.grants),
  z.array(runnerGrant),
])

export const fetchRunnerGrants = (config: PlatformConfig, token: string, signal?: AbortSignal) =>
  serviceJson(runnerUrl(config, '/grants'), runnerGrants, { token, signal })

/** Receipt state comes as a word or as an object with one; shown as a word. */
const receipt = z
  .union([
    z.string(),
    z.looseObject({ state: z.string() }).transform((r) => r.state),
    z.looseObject({ status: z.string() }).transform((r) => r.status),
    z.null(),
  ])
  .transform((r) => r ?? 'pending')

const call = z.object({
  callId: z.string(),
  answer: z.string(),
  amount,
  transactionId: z.string(),
  receipt,
})
export type CallResult = z.infer<typeof call>

export const makeCall = (
  config: PlatformConfig,
  token: string,
  grantId: string,
  body: { providerName: string; model: string; prompt: string },
) =>
  serviceJson(runnerUrl(config, `/grants/${encodeURIComponent(grantId)}/calls`), call, {
    body,
    token,
  })

const historyEntry = call.extend({
  answer: z.string().nullable(),
  outcome: z.string().optional(),
  providerName: z.string(),
  model: z.string(),
  prompt: z.string(),
  createdAt: z.string().optional(),
})
export type CallRecord = z.infer<typeof historyEntry>
export const callHistory = z.union([
  z.object({ calls: z.array(historyEntry) }).transform((v) => v.calls),
  z.array(historyEntry),
])

export const fetchCalls = (
  config: PlatformConfig,
  token: string,
  grantId: string,
  signal?: AbortSignal,
) =>
  serviceJson(runnerUrl(config, `/grants/${encodeURIComponent(grantId)}/calls`), callHistory, {
    token,
    signal,
  })

/** GET /grants/{id}/report: the report page's exact bytes. */
export async function fetchReport(
  config: PlatformConfig,
  token: string,
  grantId: string,
): Promise<Uint8Array> {
  let response: Response
  try {
    response = await fetch(runnerUrl(config, `/grants/${encodeURIComponent(grantId)}/report`), {
      headers: { authorization: `Bearer ${token}`, accept: 'text/html' },
    })
  } catch {
    throw new ServiceError(null, 'unreachable', 'The service could not be reached.')
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: string
      detail?: string
    } | null
    throw new ServiceError(
      response.status,
      body?.error ?? `http_${response.status}`,
      body?.detail ?? `The service answered ${response.status}.`,
    )
  }
  return new Uint8Array(await response.arrayBuffer())
}

// ---------- Platform API uploads ----------

const uploaded = z.object({
  url: z.string().min(1).max(200),
  sha256: z.string(),
  bytes: z.number(),
})
export type Uploaded = z.infer<typeof uploaded>

export const uploadFile = (
  kind: 'spec' | 'report',
  grantId: string,
  body: SignedBody & { contentBase64: string },
) =>
  serviceJson(
    platformUrl(`/${kind === 'spec' ? 'specs' : 'reports'}/${encodeURIComponent(grantId)}`),
    uploaded,
    { body },
  )

// ---------- Policy signer ----------

export type { SignerGrant, SignerState } from '../../integrations/signer'

export const fetchSignerGrant = (config: PlatformConfig, grantId: string, signal?: AbortSignal) =>
  fetchSigner(config.policySigner.url, grantId, signal)

/** The upload as stored, only when the service kept exactly the bytes that were hashed and signed. */
export function checkStored<T extends { sha256: string; bytes: number }>(
  uploaded: T,
  sha256: string,
  bytes: number,
): T {
  if (uploaded.sha256 !== sha256 || uploaded.bytes !== bytes) {
    throw new Error(
      'The service stored different bytes from the ones you signed (hash or size differs). Nothing was published.',
    )
  }
  return uploaded
}

/**
 * Steps 4 and 8: the wallet signs a Probono upload for the file's SHA-256, the platform stores the
 * bytes, and the stored copy is checked against what this browser hashed and signed. `onSigned`
 * runs between the two, when the wait moves from the wallet to the upload.
 */
export async function signAndUpload(
  wallet: Pick<Wallet, 'accountId' | 'signMessage'>,
  kind: 'spec' | 'report',
  grantId: string,
  bytes: Uint8Array,
  sha256: string,
  onSigned?: () => void,
): Promise<Uploaded> {
  const accountId = wallet.accountId
  if (!accountId) throw new Error('Connect your wallet first.')
  if (bytes.length > MAX_UPLOAD_BYTES)
    throw new Error(`The ${kind === 'spec' ? 'specification' : 'report'} is larger than 1 MB.`)
  const message = uploadMessage({ domain: pageDomain(), accountId, kind, grantId, sha256 })
  const { signatureMap } = await wallet.signMessage(message)
  onSigned?.()
  const uploaded = await uploadFile(kind, grantId, {
    accountId,
    message,
    signatureMap,
    contentBase64: toBase64(bytes),
  })
  // Publish only a hash of the bytes this browser hashed and signed.
  return checkStored(uploaded, sha256, bytes.length)
}

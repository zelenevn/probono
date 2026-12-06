import { type HttpHandler, HttpResponse, http } from 'msw'
import { sampleConfig } from '../../integrations/mocks'
import { platformUrl } from '../../integrations/platform'
import { sampleHold } from '../../mocks/hold'
import { MOCK_ACCOUNT } from '../../shared/wallet/mockDriver'
import type { SignerState } from './api'
import { MAX_PROMPT } from './plan'

// Sample web runner, policy signer and platform API answers for the lab workspace, replayed by
// MSW when VITE_MOCKS=1. State lives in this module, so it resets on reload. The sample signer
// cannot see the request topic, so it moves a new grant to `open` once its spec is uploaded,
// and closes a grant a few seconds after its report is uploaded.

const RUNNER = sampleConfig.webRunner.url
const SIGNER = sampleConfig.policySigner.url
const LAB_NAME = 'genomics-lab.labs.probono.eth'
const TOKEN = 'sample-runner-token'

type PlanLine = { provider: string; model: string; calls: number; unitPrice: string }
type MockCall = {
  callId: string
  providerName: string
  model: string
  prompt: string
  answer: string
  amount: string
  transactionId: string
  receipt: string
  createdAt: string
}
type MockGrant = {
  grantId: string
  accountId: string
  state: SignerState
  title: string | null
  plan: PlanLine[]
  budget: string | null
  fundBy: number
  spendBy: number
  specUploaded: boolean
  /** Epoch ms of the report upload; the sample signer closes the grant 5 s later. */
  reportUploadedAt: number | null
  calls: MockCall[]
}

const now = () => Math.floor(Date.now() / 1000)
const txId = (account: string) =>
  `${account}-${now()}-${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`
const fail = (status: number, error: string, detail: string) =>
  HttpResponse.json({ error, detail }, { status })

const grants = new Map<string, MockGrant>()
grants.set('grant-sample-active', {
  grantId: 'grant-sample-active',
  accountId: '0.0.5123401',
  state: 'active',
  title: 'Variant effect summaries for PKD1',
  plan: [
    {
      provider: 'open-models.providers.probono.eth',
      model: 'llama-3.3-70b',
      calls: 40,
      unitPrice: '2500',
    },
    { provider: 'embed.providers.probono.eth', model: 'bge-m3', calls: 20, unitPrice: '400' },
  ],
  budget: '108000',
  fundBy: now() - 3600,
  spendBy: now() + 7 * 86400,
  specUploaded: true,
  reportUploadedAt: null,
  calls: [
    {
      callId: 'call-0001',
      providerName: 'open-models.providers.probono.eth',
      model: 'llama-3.3-70b',
      prompt: 'Summarise the known pathogenic missense variants in PKD1 exon 15.',
      answer: 'Exon 15 carries most reported PKD1 missense variants; the ClinVar entries cluster…',
      amount: '2500',
      transactionId: '0.0.5123401-1764950000-000000001',
      receipt: 'recorded',
      createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    },
  ],
})
// A second, finished grant, so the grant switcher has somewhere to go.
grants.set('grant-sample-closed', {
  grantId: 'grant-sample-closed',
  accountId: '0.0.5123402',
  state: 'closed',
  title: 'CFTR folding variants: literature screen',
  plan: [
    {
      provider: 'open-models.providers.probono.eth',
      model: 'llama-3.3-70b',
      calls: 20,
      unitPrice: '2500',
    },
  ],
  budget: '50000',
  fundBy: now() - 20 * 86400,
  spendBy: now() - 6 * 86400,
  specUploaded: true,
  reportUploadedAt: Date.now() - 6 * 86_400_000,
  calls: [1, 2].map((n) => ({
    callId: `call-000${n}`,
    providerName: 'open-models.providers.probono.eth',
    model: 'llama-3.3-70b',
    prompt: `Which CFTR folding variants does paper ${n} of the screen report?`,
    answer: `Paper ${n} reports F508del and N1303K with reduced folding efficiency…`,
    amount: '2500',
    transactionId: `0.0.5123402-17641${n}0000-000000001`,
    receipt: 'recorded',
    createdAt: new Date(Date.now() - (8 - n) * 86_400_000).toISOString(),
  })),
})

const spentOf = (g: MockGrant) => g.calls.reduce((sum, c) => sum + BigInt(c.amount), 0n)

const authorized = (request: Request) => request.headers.get('authorization') === `Bearer ${TOKEN}`

const PRICES: Record<string, string> = { 'deepseek-r1': '12000', 'bge-m3': '400' }

function signerView(g: MockGrant) {
  const accepted =
    g.state === 'awaiting_request' || g.state === 'open' ? 0n : BigInt(g.budget ?? '0')
  const spent = spentOf(g)
  const refunded = g.state === 'closed' ? accepted - spent : 0n
  return {
    grantId: g.grantId,
    account: g.accountId,
    labAccountId: MOCK_ACCOUNT,
    state: g.state,
    terms:
      g.state === 'awaiting_request' || !g.budget || !g.title
        ? null
        : {
            budget: g.budget,
            fundBy: g.fundBy,
            spendBy: g.spendBy,
            lab: LAB_NAME,
            title: g.title,
            plan: g.plan,
          },
    received: accepted.toString(),
    accepted: accepted.toString(),
    spent: spent.toString(),
    refunded: refunded.toString(),
    balance: (accepted - spent - refunded).toString(),
    contributions:
      accepted > 0n
        ? [
            {
              contributor: '0.0.4900321',
              amount: accepted.toString(),
              accepted: accepted.toString(),
              returned: refunded.toString(),
              transactionId: '0.0.4900321-1764940000-000000002',
              consensusTimestamp: '1764940000.000000002',
            },
          ]
        : [],
    returns:
      refunded > 0n
        ? [
            {
              transactionId: txId('0.0.7162784'),
              consensusTimestamp: `${now()}.000000000`,
              kind: 'unspent',
              credits: [{ account: '0.0.4900321', amount: refunded.toString() }],
            },
          ]
        : [],
    payments: [],
    refunds: [],
  }
}

export const handlers: HttpHandler[] = [
  // The lab name itself comes from the application mocks (features/applications/mocks.ts):
  // the sample wallet holds the issued lab name genomics-lab.labs.probono.eth.

  // Web runner.
  http.post(`${RUNNER}/session`, async ({ request }) => {
    const body = (await request.json()) as { accountId?: string; message?: string }
    if (!body.accountId || !body.message?.includes('Probono sign-in'))
      return fail(400, 'message_invalid', 'Not a Probono sign-in message.')
    return HttpResponse.json(
      {
        token: TOKEN,
        accountId: body.accountId,
        expiresAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
      },
      { status: 201 },
    )
  }),
  http.post(`${RUNNER}/quotes`, async ({ request }) => {
    if (!authorized(request)) return fail(401, 'unauthorized', 'Sign in again.')
    const body = (await request.json()) as { providerName: string; model: string }
    return HttpResponse.json({
      providerName: body.providerName,
      model: body.model,
      unitPrice: PRICES[body.model] ?? '2500',
      payTo: '0.0.4901002',
      maxOutputTokens: 1024,
    })
  }),
  http.get(`${RUNNER}/grants`, ({ request }) => {
    if (!authorized(request)) return fail(401, 'unauthorized', 'Sign in again.')
    return HttpResponse.json({
      grants: [...grants.values()].map((g) => ({
        grantId: g.grantId,
        accountId: g.accountId,
        state: g.state,
        title: g.title,
      })),
    })
  }),
  http.post(`${RUNNER}/grants`, async ({ request }) => {
    if (!authorized(request)) return fail(401, 'unauthorized', 'Sign in again.')
    await sampleHold('runner')
    const body = (await request.json()) as { labName?: string }
    if (body.labName !== LAB_NAME)
      return fail(403, 'name_not_yours', `${body.labName} does not point to this account.`)
    const open = [...grants.values()].filter((g) => g.state !== 'closed' && g.state !== 'expired')
    if (open.length >= 3)
      return fail(409, 'too_many_open_grants', 'This account already has three open grants.')
    const grantId = `grant-${Math.random().toString(16).slice(2, 10)}`
    const accountId = `0.0.${5_123_500 + grants.size}`
    grants.set(grantId, {
      grantId,
      accountId,
      state: 'awaiting_request',
      title: null,
      plan: [],
      budget: null,
      fundBy: 0,
      spendBy: 0,
      specUploaded: false,
      reportUploadedAt: null,
      calls: [],
    })
    return HttpResponse.json(
      { grantId, accountId, transactionId: txId(accountId) },
      { status: 201 },
    )
  }),
  http.get(`${RUNNER}/grants/:grantId/calls`, ({ request, params }) => {
    if (!authorized(request)) return fail(401, 'unauthorized', 'Sign in again.')
    const grant = grants.get(String(params.grantId))
    if (!grant) return fail(404, 'unknown_grant', 'No such grant.')
    return HttpResponse.json({ calls: [...grant.calls].reverse() })
  }),
  http.post(`${RUNNER}/grants/:grantId/calls`, async ({ request, params }) => {
    if (!authorized(request)) return fail(401, 'unauthorized', 'Sign in again.')
    await sampleHold('runner')
    const grant = grants.get(String(params.grantId))
    if (!grant) return fail(404, 'unknown_grant', 'No such grant.')
    const body = (await request.json()) as { providerName: string; model: string; prompt: string }
    if (body.prompt.length > MAX_PROMPT)
      return fail(400, 'prompt_too_long', 'The prompt is longer than 16,000 characters.')
    if (grant.state !== 'active')
      return fail(409, 'grant_not_active', `The grant is ${grant.state}.`)
    const line = grant.plan.find((l) => l.provider === body.providerName && l.model === body.model)
    if (!line) return fail(403, 'not_in_plan', `${body.model} is not in the plan.`)
    if (body.providerName.startsWith('protein-fold'))
      return fail(403, 'provider_delisted', 'The provider is delisted.')
    const used = grant.calls.filter((c) => c.model === line.model).length
    if (used >= line.calls) return fail(403, 'over_budget', 'This plan line is used up.')
    const result: MockCall = {
      callId: `call-${String(grant.calls.length + 1).padStart(4, '0')}`,
      providerName: body.providerName,
      model: body.model,
      prompt: body.prompt,
      answer: `Sample answer from ${body.model}: ${body.prompt.slice(0, 120)}`,
      amount: line.unitPrice,
      transactionId: txId(grant.accountId),
      receipt: 'recorded',
      createdAt: new Date().toISOString(),
    }
    grant.calls.push(result)
    return HttpResponse.json(result, { status: 201 })
  }),
  http.get(`${RUNNER}/grants/:grantId/report`, async ({ request, params }) => {
    if (!authorized(request)) return fail(401, 'unauthorized', 'Sign in again.')
    await sampleHold('runner')
    const grant = grants.get(String(params.grantId))
    if (!grant) return fail(404, 'unknown_grant', 'No such grant.')
    const rows = grant.calls
      .map((c) => `<tr><td>${c.callId}</td><td>${c.model}</td><td>${c.amount}</td></tr>`)
      .join('')
    return new HttpResponse(
      `<!doctype html><html><head><meta charset="utf-8"><title>${grant.grantId} report</title></head><body><h1>${grant.title ?? grant.grantId}</h1><table>${rows}</table></body></html>`,
      { headers: { 'content-type': 'text/html; charset=utf-8' } },
    )
  }),

  // Platform API uploads.
  http.post(platformUrl('/specs/:grantId'), ({ params, request }) =>
    upload('spec', String(params.grantId), request),
  ),
  http.post(platformUrl('/reports/:grantId'), ({ params, request }) =>
    upload('report', String(params.grantId), request),
  ),

  // Policy signer.
  http.get(`${SIGNER}/grants/:grantId`, ({ params }) => {
    const grant = grants.get(String(params.grantId))
    if (!grant) return fail(404, 'unknown_grant', `no grant ${params.grantId} was opened here`)
    if (grant.reportUploadedAt !== null && Date.now() - grant.reportUploadedAt > 5000)
      grant.state = 'closed'
    return HttpResponse.json(signerView(grant))
  }),
]

async function upload(kind: 'spec' | 'report', grantId: string, request: Request) {
  const grant = grants.get(grantId)
  if (!grant) return fail(404, 'unknown_grant', 'No such grant.')
  const body = (await request.json()) as {
    accountId?: string
    message?: string
    contentBase64?: string
  }
  if (body.accountId !== MOCK_ACCOUNT)
    return fail(403, 'not_grant_lab', "Only the grant's lab may upload.")
  if (!body.message?.includes(`Kind: ${kind}`) || !body.message.includes(`Grant: ${grantId}`))
    return fail(400, 'message_invalid', 'The signed text does not match this upload.')
  const bytes = Uint8Array.from(atob(body.contentBase64 ?? ''), (c) => c.charCodeAt(0))
  if (bytes.length > 1_000_000) return fail(413, 'too_large', 'At most 1 MB.')
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  if (kind === 'spec') {
    grant.specUploaded = true
    // The sample signer sees the request "published" once the spec exists.
    if (grant.state === 'awaiting_request') {
      grant.state = 'open'
      grant.title = 'Grant opened in the browser'
      grant.budget = '100000'
      grant.fundBy = now() + 86400
      grant.spendBy = now() + 7 * 86400
    }
  } else {
    grant.reportUploadedAt = Date.now()
  }
  const ext = kind === 'spec' ? 'md' : 'html'
  return HttpResponse.json(
    {
      url: platformUrl(`/${kind === 'spec' ? 'specs' : 'reports'}/${grantId}.${ext}`),
      sha256,
      bytes: bytes.length,
    },
    { status: 201 },
  )
}

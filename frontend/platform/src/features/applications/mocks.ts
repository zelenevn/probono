import { type HttpHandler, HttpResponse, http } from 'msw'
import { MOCK_ACCOUNT } from '../../shared/wallet/mockDriver'
import type { ApplicationRecord } from './api'
import { applicationsBase } from './api'
import { parseApplicationMessage } from './message'
import type { ApplicationPayload } from './payload'

// Sample answers of the platform API's application routes, replayed by MSW when VITE_MOCKS=1.
// The sample wallet already has an issued lab name, an issued donor name and a provider name
// under review; new applications are kept in memory as `submitted`. A requested label of
// `taken` answers 409 name_taken, so the error text can be seen.
// To preview the other donor name states on /donor and after a gift, set localStorage
// `probono.sample.donorName` to `none` (no donor application) or `review` (under review) and reload.

const issued = (
  id: string,
  role: ApplicationRecord['role'],
  label: string,
  form: Record<string, string>,
): ApplicationRecord => ({
  id,
  role,
  status: 'name_issued',
  ensName: `${label}.${role}s.probono.eth`,
  label,
  agentAccount: MOCK_ACCOUNT,
  ownerAccount: MOCK_ACCOUNT,
  ownerKeyOnAgentAccount: true,
  form: { ...form, label, agentAccount: MOCK_ACCOUNT },
  submittedAt: '2026-12-04T09:12:00Z',
  approvedAt: '2026-12-04T16:40:00Z',
  nameIssuedAt: '2026-12-04T16:41:00Z',
  rejectedAt: null,
  rejectionReason: null,
  ensTransaction: '0x8c1f2e3d4c5b6a79887766554433221100ffeeddccbbaa998877665544332211',
})

const SAMPLES: ApplicationRecord[] = [
  issued('app-sample-lab', 'lab', 'genomics-lab', {
    labName: 'Halvorsen Genomics Lab',
    website: 'https://halvorsen-lab.example.org',
    description: 'We study inherited kidney disease with language models.',
  }),
  // Issued, but the service has no ENS transaction hash for it: the name shows without a link.
  {
    ...issued('app-sample-donor', 'donor', 'northwind', {
      donorName: 'Northwind Science Fund',
      website: 'https://northwind.example.org',
    }),
    ensTransaction: null,
  },
  {
    ...issued('app-sample-provider', 'provider', 'node-a', {
      providerName: 'Node A Compute',
      website: 'https://node-a.example.org',
      endpoint: 'https://node-a.example.org/v1',
      models: 'llama3.2:3b',
    }),
    status: 'submitted',
    approvedAt: null,
    nameIssuedAt: null,
    ensTransaction: null,
  },
]

function sampleDonorState(): string | null {
  try {
    return globalThis.localStorage?.getItem('probono.sample.donorName') ?? null
  } catch {
    return null
  }
}

/** The sample donor name as the preview asks for: issued (default), under review or absent. */
function withDonorState(apps: ApplicationRecord[]): ApplicationRecord[] {
  const state = sampleDonorState()
  if (state === 'none') return apps.filter((a) => a.role !== 'donor')
  if (state !== 'review') return apps
  return apps.map((a) =>
    a.role === 'donor'
      ? { ...a, status: 'submitted', approvedAt: null, nameIssuedAt: null, ensTransaction: null }
      : a,
  )
}

const store = new Map<string, ApplicationRecord>(withDonorState(SAMPLES).map((a) => [a.id, a]))
let counter = 0

const error = (code: string, detail: string, status: number) =>
  HttpResponse.json({ error: code, detail }, { status })

export const handlers: HttpHandler[] = [
  http.post(applicationsBase(), async ({ request }) => {
    const payload = (await request.json()) as ApplicationPayload
    const fields = parseApplicationMessage(payload.message ?? '')
    if (!fields) return error('message_invalid', 'Not a Probono application.', 400)
    const label = payload.form?.label ?? ''
    if (label === 'taken') return error('name_taken', `${fields['Requested name']} is taken.`, 409)
    counter += 1
    const id = `app-sample-${String(counter).padStart(4, '0')}`
    store.set(id, {
      id,
      role: payload.role,
      status: 'submitted',
      ensName: fields['Requested name'] ?? '',
      label,
      agentAccount: fields['Agent account'] ?? payload.accountId,
      ownerAccount: payload.accountId,
      ownerKeyOnAgentAccount: null,
      form: payload.form,
      submittedAt: new Date().toISOString(),
      approvedAt: null,
      nameIssuedAt: null,
      rejectedAt: null,
      rejectionReason: null,
      ensTransaction: null,
    })
    return HttpResponse.json({ id, status: 'submitted' }, { status: 201 })
  }),
  http.get(`${applicationsBase()}/:id`, ({ params }) => {
    const app = store.get(String(params.id))
    return app ? HttpResponse.json(app) : error('not_found', 'No such application.', 404)
  }),
  http.get(applicationsBase(), ({ request }) => {
    const account = new URL(request.url).searchParams.get('account')
    const applications = [...store.values()]
      .filter((a) => a.ownerAccount === account)
      .sort((x, y) => y.submittedAt.localeCompare(x.submittedAt))
      .map(({ id, role, status, ensName, submittedAt }) => ({
        id,
        role,
        status,
        ensName,
        submittedAt,
      }))
    return HttpResponse.json({ applications })
  }),
]

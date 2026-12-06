import { type HttpHandler, HttpResponse, http } from 'msw'
import { platformUrl } from '../../integrations/platform'
import { MOCK_ACCOUNT, MOCK_CREATED_ACCOUNT } from '../../shared/wallet/mockDriver'
import type { Pairing, PairingRole } from './api'

// Sample pairings of the platform API, replayed by MSW when VITE_MOCKS=1. Their state is kept in
// sessionStorage, so a reload continues where the tab stopped (as the real service does).
//   /connect/7F3K-Q2XM  lab, waiting          /connect/PRVD-7F3K  provider, waiting
//   /connect/D2NR-7F3K  donor, waiting        /connect/BYR2-7F3K  buyer, waiting
//   /connect/XPRD-7F3K  expired               /connect/LATE-7F3K  lab, expires in 2 minutes
//   /connect/USED-7F3K  lab, used by another wallet
//   /connect/MSMT-7F3K  lab, the service refuses the account (account_mismatch)

const STORE = 'probono.sample.pairings'
/** The all-zero ED25519 key: its fingerprint is 6668-7aad-f862-bd77. */
const AGENT_KEY = '00'.repeat(32)
const MINUTE = 60_000

function sample(code: string, role: PairingRole, over: Partial<Pairing> = {}): Pairing {
  const now = Date.now()
  return {
    code,
    role,
    agentPublicKey: AGENT_KEY,
    fingerprint: '6668-7aad-f862-bd77',
    status: 'waiting',
    accountId: null,
    ownerAccount: null,
    applicationId: null,
    ensName: null,
    createdAt: new Date(now - MINUTE).toISOString(),
    expiresAt: new Date(now + 14 * MINUTE).toISOString(),
    ...over,
  }
}

function seed(): Record<string, Pairing> {
  const now = Date.now()
  const list = [
    sample('7F3K-Q2XM', 'lab'),
    sample('PRVD-7F3K', 'provider'),
    sample('D2NR-7F3K', 'donor'),
    sample('BYR2-7F3K', 'buyer'),
    sample('MSMT-7F3K', 'lab'),
    sample('XPRD-7F3K', 'lab', {
      status: 'expired',
      expiresAt: new Date(now - MINUTE).toISOString(),
    }),
    sample('LATE-7F3K', 'lab', { expiresAt: new Date(now + 2 * MINUTE).toISOString() }),
    sample('USED-7F3K', 'lab', {
      status: 'account_created',
      accountId: '0.0.4900777',
      ownerAccount: '0.0.4900321',
    }),
  ]
  return Object.fromEntries(list.map((p) => [p.code, p]))
}

function load(): Record<string, Pairing> {
  try {
    const raw = sessionStorage.getItem(STORE)
    if (raw) return JSON.parse(raw) as Record<string, Pairing>
  } catch {
    // Fall through to fresh samples.
  }
  return seed()
}

function save(all: Record<string, Pairing>) {
  try {
    sessionStorage.setItem(STORE, JSON.stringify(all))
  } catch {
    // Samples only; a reload starts over.
  }
}

const error = (code: string, detail: string, status: number) =>
  HttpResponse.json({ error: code, detail }, { status })

const normalize = (raw: string) => {
  const flat = decodeURIComponent(raw).toUpperCase().replace('-', '')
  return flat.length === 8 ? `${flat.slice(0, 4)}-${flat.slice(4)}` : flat
}

export const handlers: HttpHandler[] = [
  http.get(platformUrl('/pairings/:code'), ({ params }) => {
    const pairing = load()[normalize(String(params.code))]
    return pairing
      ? HttpResponse.json(pairing)
      : error('pairing_unknown', 'no pairing has this code', 404)
  }),
  http.post(platformUrl('/pairings/:code/account'), async ({ params, request }) => {
    const all = load()
    const code = normalize(String(params.code))
    const pairing = all[code]
    if (!pairing) return error('pairing_unknown', `no pairing ${code}`, 404)
    if (pairing.status === 'expired')
      return error('pairing_expired', `pairing ${code} expired`, 410)
    const { accountId } = (await request.json()) as { accountId: string }
    if (pairing.status !== 'waiting' && pairing.accountId !== accountId)
      return error('pairing_state', `pairing ${code} already has account ${pairing.accountId}`, 409)
    if (code === 'MSMT-7F3K' || accountId !== MOCK_CREATED_ACCOUNT)
      return error(
        'account_mismatch',
        `the other key of ${accountId} is not the key of ${MOCK_ACCOUNT}, which paid for its creation`,
        400,
      )
    all[code] = { ...pairing, status: 'account_created', accountId, ownerAccount: MOCK_ACCOUNT }
    save(all)
    return HttpResponse.json(all[code])
  }),
  http.post(platformUrl('/pairings/:code/application'), async ({ params, request }) => {
    const all = load()
    const code = normalize(String(params.code))
    const pairing = all[code]
    if (!pairing) return error('pairing_unknown', `no pairing ${code}`, 404)
    if (!pairing.accountId) return error('pairing_state', `pairing ${code} has no account yet`, 409)
    const { applicationId } = (await request.json()) as { applicationId: string }
    all[code] = { ...pairing, status: 'applied', applicationId }
    save(all)
    return HttpResponse.json(all[code])
  }),
]

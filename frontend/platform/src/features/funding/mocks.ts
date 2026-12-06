import { type HttpHandler, HttpResponse, http, passthrough } from 'msw'
import { decodeFunctionData, encodeFunctionResult } from 'viem'
import { platformUrl } from '../../integrations/platform'
import { MOCK_ACCOUNT } from '../../shared/wallet/mockDriver'
import { sampleGrants } from '../grants/fixtures'
import { SAMPLE_OWNER_KEY } from '../owner/mocks'
import { routerAbi } from './math'
import { mirrorUrl } from './mirror'

// Sample answers for the funding dialog, replayed by MSW when VITE_MOCKS=1: the platform API's
// request checks, and Mirror Node reads for the mock wallet and the sample grant accounts only.
// Every other Mirror Node read passes through to the live testnet.

const ids = new Set(sampleGrants.map((g) => g.id))
/** Sample grants whose checks fail, to show the disabled state. */
const FAILING = new Set(['0163'])

const verification = (grantId: string) => {
  const failing = FAILING.has(grantId)
  return {
    grantId,
    passed: !failing,
    checkedAt: '2026-12-05T18:00:00Z',
    checks: [
      {
        id: 'lab',
        result: 'pass',
        detail: 'The request came from 0.0.4851002, the account in the lab name.',
      },
      {
        id: 'grantKey',
        result: 'pass',
        detail: "The grant key is policy AND (lab OR refund) with the signer's policy key.",
      },
      {
        id: 'providers',
        result: 'pass',
        detail: 'Every provider in the plan is listed under providers.probono.eth.',
      },
      failing
        ? {
            id: 'budget',
            result: 'fail',
            detail: 'The budget is 40% above the plan at live prices.',
          }
        : { id: 'budget', result: 'pass', detail: 'The budget matches the plan at live prices.' },
    ],
  }
}

/** Sample wallet: 25 HBAR and 0.5 USDC, so a larger contribution offers the swap. */
const WALLET_TINYBAR = 2_500_000_000
const WALLET_USDC = 500_000
const grantAccounts = new Set<string>(sampleGrants.map((g) => g.grantAccount))
/** Sample grant accounts that hold no USDC yet: the first contribution opens them. */
// Every sample open grant already has donors, so its account already holds USDC.
const NEW_GRANTS = new Set<string>()

/** The pool at creation (ADR 0004): 214.26 HBAR against 10.013584 USDC, 0.3% fee. */
const RESERVE_HBAR = 21_426_158_969n
const RESERVE_USDC = 10_013_584n
const amountOut = (tinybarIn: bigint) => {
  const withFee = tinybarIn * 997n
  return (withFee * RESERVE_USDC) / (RESERVE_HBAR * 1000n + withFee)
}

export const handlers: HttpHandler[] = [
  http.get(platformUrl('/requests/:grantId/verification'), ({ params }) => {
    const grantId = String(params.grantId)
    return ids.has(grantId)
      ? HttpResponse.json(verification(grantId))
      : HttpResponse.json(
          { error: 'unknown_grant', detail: `No request ${grantId}.` },
          { status: 404 },
        )
  }),
  http.get(mirrorUrl('/api/v1/accounts/:id'), ({ params }) =>
    params.id === MOCK_ACCOUNT
      ? HttpResponse.json({
          account: MOCK_ACCOUNT,
          balance: { balance: WALLET_TINYBAR },
          evm_address: `0x${(4823001).toString(16).padStart(40, '0')}`,
          // The owner page reads the wallet's key from the same record.
          key: { _type: 'ED25519', key: SAMPLE_OWNER_KEY },
        })
      : passthrough(),
  ),
  http.get(mirrorUrl('/api/v1/accounts/:id/tokens'), ({ params, request }) => {
    const id = String(params.id)
    const tokenId = new URL(request.url).searchParams.get('token.id')
    if (id === MOCK_ACCOUNT)
      return HttpResponse.json({ tokens: [{ token_id: tokenId, balance: WALLET_USDC }] })
    if (grantAccounts.has(id))
      return HttpResponse.json({
        tokens: NEW_GRANTS.has(id) ? [] : [{ token_id: tokenId, balance: 0 }],
      })
    return passthrough()
  }),
  http.get(mirrorUrl('/api/v1/network/exchangerate'), () =>
    HttpResponse.json({
      current_rate: { cent_equivalent: 140_486, hbar_equivalent: 30_000, expiration_time: 0 },
    }),
  ),
  http.post(mirrorUrl('/api/v1/contracts/call'), async ({ request }) => {
    const body = (await request.json()) as { data: `0x${string}` }
    const call = decodeFunctionData({ abi: routerAbi, data: body.data })
    if (call.functionName !== 'getAmountsOut') return passthrough()
    const [tinybarIn] = call.args
    return HttpResponse.json({
      result: encodeFunctionResult({
        abi: routerAbi,
        functionName: 'getAmountsOut',
        result: [tinybarIn, amountOut(tinybarIn)],
      }),
    })
  }),
]

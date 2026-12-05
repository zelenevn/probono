import { type HttpHandler, HttpResponse, http } from 'msw'
import { probono } from '../../integrations/probono'
import { MOCK_ACCOUNT } from '../../shared/wallet/mockDriver'
import { encodeOneOfTwo } from './key'

// Mirror Node account reads for sample accounts only, replayed by MSW when VITE_MOCKS=1. Every
// other account is read live.

/** The sample wallet's public key (ED25519) and a sample agent key. */
export const SAMPLE_OWNER_KEY = '5f2b7e0c9a14d3b8e6f1a2c4d7e9b0a3c5f8e1d2b4a6c9e0f3d5b7a1c8e2f4d6'
const SAMPLE_AGENT_KEY = '9d4e1b6a3f0c8e2d5b7a9c1e4f6d8b0a2c5e7f9d1b3a6c8e0f2d4b6a8c1e3f5d'

/** The sample donor agent: key "1 of 2: agent or the sample wallet", so /owner can act on it. */
export const SAMPLE_OWNED_KEY = {
  _type: 'ProtobufEncoded',
  key: encodeOneOfTwo(SAMPLE_AGENT_KEY, SAMPLE_OWNER_KEY),
}

export function mirrorAccountHandlers({
  accountId,
  tinybars,
  usdc,
  key,
}: {
  accountId: string
  tinybars: string
  /** null: not associated with USDC. */
  usdc: string | null
  key: { _type: string; key: string } | null
}): HttpHandler[] {
  const base = `${probono.mirrorNodeUrl}/api/v1/accounts/${accountId}`
  return [
    http.get(base, () =>
      HttpResponse.json({
        account: accountId,
        deleted: false,
        created_timestamp: '1764500000.000000000',
        key: key ?? SAMPLE_OWNED_KEY,
        balance: { balance: Number(tinybars), timestamp: '1764780000.000000000', tokens: [] },
      }),
    ),
    http.get(`${base}/tokens`, () =>
      HttpResponse.json({
        tokens: usdc === null ? [] : [{ token_id: probono.usdc.tokenId, balance: Number(usdc) }],
        links: { next: null },
      }),
    ),
  ]
}

export const handlers: HttpHandler[] = mirrorAccountHandlers({
  accountId: MOCK_ACCOUNT,
  tinybars: '250000000000',
  usdc: '0',
  key: { _type: 'ED25519', key: SAMPLE_OWNER_KEY },
})

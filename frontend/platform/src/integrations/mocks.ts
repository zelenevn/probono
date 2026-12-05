import { type HttpHandler, HttpResponse, http } from 'msw'
import type { PlatformConfig } from './platform'
import { platformUrl } from './platform'

// Sample GET /config, replayed by MSW when VITE_MOCKS=1. Local service addresses, testnet IDs.
export const sampleConfig: PlatformConfig = {
  network: 'testnet',
  policySigner: {
    url: 'http://localhost:8081',
    policyKey:
      '302a300506032b6570032100b3c0a1f2e4d5c6b7a8f9e0d1c2b3a4958677685940a1b2c3d4e5f60718293a4b',
    reachable: true,
  },
  webRunner: { url: 'http://localhost:8088' },
  topics: { requestFeed: '0.0.11726411', receiptLog: '0.0.11726414' },
  usdc: { tokenId: '0.0.429274', decimals: 6 },
  facilitatorFeePayer: '0.0.7162784',
  swap: { router: '0.0.19264', whbar: '0.0.15058', pair: '0.0.11735415' },
  ens: {
    labs: 'labs.probono.eth',
    donors: 'donors.probono.eth',
    providers: 'providers.probono.eth',
  },
  plugin: { marketplace: 'zelenevn/probono', name: 'probono', version: '0.5.0' },
}

export const handlers: HttpHandler[] = [
  http.get(platformUrl('/config'), () => HttpResponse.json(sampleConfig)),
]

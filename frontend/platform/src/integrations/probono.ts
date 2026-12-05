// The network constants the platform reads before (or without) the platform API's GET /config.
// Kept here, inside frontend/, by rule: nothing outside frontend/ is imported. Values match the
// testnet deployment; where GET /config is available, new screens take them from there
// (integrations/platform.ts).

export const probono = {
  network: 'testnet',
  mirrorNodeUrl: 'https://testnet.mirrornode.hedera.com',
  topics: {
    requests: { id: '0.0.11726411', memo: 'probono:requests:v1' },
    receipts: { id: '0.0.11726414', memo: 'probono:receipts:v1' },
  },
  usdc: { tokenId: '0.0.429274', decimals: 6 },
  facilitatorFeePayer: '0.0.7162784',
  swap: { router: '0.0.19264', whbar: '0.0.15058', pair: '0.0.11735415' },
  ens: {
    labs: 'labs.probono.eth',
    donors: 'donors.probono.eth',
    providers: 'providers.probono.eth',
  },
} as const

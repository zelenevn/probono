import type { WalletDriver } from './types'

// VITE_MOCKS=1 only (local dev, the smoke suite): a fake wallet that connects at once as a
// testnet-shaped sample account and "signs" with a placeholder. No wallet library is loaded,
// and nothing it signs verifies.

export const MOCK_ACCOUNT = '0.0.4823001'

const toBase64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)))

export function createMockDriver(): WalletDriver {
  return {
    restore: async () => MOCK_ACCOUNT,
    connect: async () => MOCK_ACCOUNT,
    disconnect: async () => {},
    signMessage: async (accountId, text) => ({
      signatureMap: toBase64(`sample-signature:${accountId}:${text.length}`),
    }),
    // A testnet-shaped transaction ID; nothing is sent.
    execute: async (accountId) => {
      const now = Date.now()
      return {
        transactionId: `${accountId}-${Math.floor(now / 1000)}-${String((now % 1000) * 1e6).padStart(9, '0')}`,
      }
    },
    onAccountChange: () => () => {},
  }
}

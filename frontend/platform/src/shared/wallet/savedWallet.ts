// What AppKit and hedera-wallet-connect keep in localStorage about the last wallet. A disconnect
// clears it, so the next Connect asks which wallet to use instead of bringing back the old one.
// The WalletConnect session itself lives in IndexedDB and ends with the provider's disconnect.
// This file is in the main bundle and imports nothing from the wallet libraries.

/** Keys that name the last wallet or let a reload reconnect it. */
const LAST_WALLET_KEYS = new Set([
  '@appkit/wallet_id',
  '@appkit/wallet_name',
  '@appkit/active_namespace',
  '@appkit/connected_namespaces',
  '@appkit/connections',
  '@appkit/recent_wallet',
  '@appkit/recent_wallets',
  '@appkit/native_balance_cache',
  '@appkit/identity_cache',
  'WALLETCONNECT_DEEPLINK_CHOICE',
])

const isLastWalletKey = (key: string) =>
  LAST_WALLET_KEYS.has(key) ||
  // One per namespace: `@appkit/hedera:connected_connector_id`.
  (key.startsWith('@appkit/') && key.endsWith(':connected_connector_id'))

/** Forgets the last wallet. Storage can be blocked; then there is nothing saved to forget. */
export function forgetSavedWallet(storage?: Storage | null) {
  try {
    // Reading localStorage itself throws where storage is blocked.
    const store = storage === undefined ? globalThis.localStorage : storage
    if (!store) return
    const keys: string[] = []
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key !== null && isLastWalletKey(key)) keys.push(key)
    }
    for (const key of keys) store.removeItem(key)
    // On load AppKit drops its cached account when the last status was "disconnected".
    store.setItem('@appkit/connection_status', 'disconnected')
    // hedera-wallet-connect reconnects a browser-extension wallet on load unless this is set.
    // Picking the extension in the wallet picker clears it.
    store.setItem('@hwc/injected-disconnected', 'true')
  } catch {
    // Blocked storage: nothing was saved.
  }
}

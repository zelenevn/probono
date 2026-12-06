import { describe, expect, it } from 'vitest'
import { forgetSavedWallet } from './savedWallet'

/** A Map-backed Storage, as the browser's localStorage behaves. */
function memoryStorage(entries: Record<string, string>): Storage {
  const map = new Map(Object.entries(entries))
  return {
    get length() {
      return map.size
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
    clear: () => map.clear(),
  }
}

const snapshot = (store: Storage) =>
  Object.fromEntries(
    Array.from({ length: store.length }, (_, i) => store.key(i) as string).map((key) => [
      key,
      store.getItem(key),
    ]),
  )

describe('forgetSavedWallet', () => {
  it('removes what lets a reload or a Connect bring back the last wallet', () => {
    const store = memoryStorage({
      '@appkit/wallet_id': 'hashpack',
      '@appkit/wallet_name': 'HashPack',
      '@appkit/active_namespace': 'hedera',
      '@appkit/connected_namespaces': 'hedera',
      '@appkit/connections': '{}',
      '@appkit/hedera:connected_connector_id': 'walletConnect',
      '@appkit/eip155:connected_connector_id': 'injected',
      '@appkit/recent_wallet': '{}',
      '@appkit/recent_wallets': '[]',
      '@appkit/connection_status': 'connected',
      WALLETCONNECT_DEEPLINK_CHOICE: '{}',
    })
    forgetSavedWallet(store)
    expect(snapshot(store)).toEqual({
      '@appkit/connection_status': 'disconnected',
      '@hwc/injected-disconnected': 'true',
    })
  })

  it('leaves the rest of the page storage alone', () => {
    const store = memoryStorage({
      'pb-theme': 'dark',
      '@appkit/disconnected_connector_ids': '{}',
      '@appkit/latest_version': '1.8.24',
      wc_storage_version: '1',
    })
    forgetSavedWallet(store)
    expect(snapshot(store)).toMatchObject({
      'pb-theme': 'dark',
      '@appkit/disconnected_connector_ids': '{}',
      '@appkit/latest_version': '1.8.24',
      wc_storage_version: '1',
    })
  })

  it('does nothing when storage is missing or blocked', () => {
    expect(() => forgetSavedWallet(null)).not.toThrow()
    const blocked = memoryStorage({})
    blocked.setItem = () => {
      throw new Error('SecurityError')
    }
    expect(() => forgetSavedWallet(blocked)).not.toThrow()
  })
})

import type { AppKit } from '@reown/appkit'
import { HEDERA_NETWORK, toAccountId, type WalletDriver } from './types'

// Real wallets: Reown AppKit with the native `hedera` adapter from @hashgraph/hedera-wallet-connect,
// the path the library recommends. Hedera testnet only; HashPack, Kabila and Dropp all speak it.
// This module is the root of the lazy wallet chunk: WalletProvider imports it with import()
// only when someone connects, lands on an apply screen, or reloads with a session.
//
// The libraries load inside `createHederaDriver`, after the Node polyfills, so they never run
// before Buffer exists.

/** How long a modal-less moment (between closing the picker and the session arriving) may last. */
const CLOSE_GRACE_MS = 1500

export async function createHederaDriver(projectId: string): Promise<WalletDriver> {
  await import('./polyfills')
  const [
    { HederaAdapter, HederaChainDefinition, HederaProvider, hederaNamespace },
    { createAppKit },
  ] = await Promise.all([import('@hashgraph/hedera-wallet-connect'), import('@reown/appkit')])

  const testnet = HederaChainDefinition.Native.Testnet
  const origin = window.location.origin
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href
  // The wallet shows these; `url` must match the page's origin (allowed in the Reown project).
  const metadata = {
    name: 'Probono',
    description: 'Research compute funded by donors, paid on Hedera.',
    url: origin,
    icons: icon ? [icon] : [],
  }

  const provider = await HederaProvider.init({ projectId, metadata })
  const adapter = new HederaAdapter({ projectId, networks: [testnet], namespace: hederaNamespace })
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches

  const appKit: AppKit = createAppKit({
    adapters: [adapter],
    // The library's documented setup: HederaProvider extends UniversalProvider, but AppKit's
    // copy of the type differs (see the package README).
    universalProvider: provider as unknown as NonNullable<
      Parameters<typeof createAppKit>[0]['universalProvider']
    >,
    projectId,
    metadata,
    networks: [testnet],
    defaultNetwork: testnet,
    themeMode: prefersDark ? 'dark' : 'light',
    // Sign-in only: no email or social accounts, swaps, on-ramp, history or analytics.
    features: {
      analytics: false,
      email: false,
      socials: false,
      swaps: false,
      onramp: false,
      send: false,
      receive: false,
      history: false,
    },
  })

  const currentAccount = () => toAccountId(appKit.getAccount(hederaNamespace)?.address)

  return {
    async restore() {
      // AppKit restores a saved WalletConnect session on its own. Wait until it settles.
      const settled = (status: string | undefined) =>
        status === 'connected' || status === 'disconnected'
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => finish(currentAccount()), 8000)
        const unsubscribe = appKit.subscribeAccount((account) => {
          if (settled(account.status))
            finish(account.isConnected ? toAccountId(account.address) : null)
        }, hederaNamespace)
        function finish(accountId: string | null) {
          window.clearTimeout(timer)
          unsubscribe()
          resolve(accountId)
        }
        const now = appKit.getAccount(hederaNamespace)
        if (settled(now?.status)) finish(now?.isConnected ? currentAccount() : null)
      })
    },

    async connect() {
      const existing = currentAccount()
      if (existing) return existing
      return new Promise((resolve) => {
        let closeTimer: number | undefined
        const unsubscribeAccount = appKit.subscribeAccount((account) => {
          const accountId = account.isConnected ? toAccountId(account.address) : null
          if (accountId) finish(accountId)
        }, hederaNamespace)
        const unsubscribeState = appKit.subscribeState((state) => {
          if (state.open) {
            window.clearTimeout(closeTimer)
            return
          }
          // Closing the picker right after approving can precede the account event.
          closeTimer = window.setTimeout(() => finish(currentAccount()), CLOSE_GRACE_MS)
        })
        function finish(accountId: string | null) {
          window.clearTimeout(closeTimer)
          unsubscribeAccount()
          unsubscribeState()
          if (accountId) void appKit.close()
          resolve(accountId)
        }
        appKit.open({ view: 'Connect', namespace: hederaNamespace }).catch(() => finish(null))
      })
    },

    async disconnect() {
      await appKit.disconnect(hederaNamespace)
    },

    async signMessage(accountId, text) {
      // HIP-820: the wallet prefixes "\x19Hedera Signed Message:\n<length>" before signing.
      const { signatureMap } = await provider.hedera_signMessage({
        signerAccountId: `${HEDERA_NETWORK}:${accountId}`,
        message: text,
      })
      return { signatureMap }
    },

    onAccountChange(listener) {
      let last = currentAccount()
      return appKit.subscribeAccount((account) => {
        const next = account.isConnected ? toAccountId(account.address) : null
        if (account.status === 'connecting' || account.status === 'reconnecting') return
        if (next !== last) {
          last = next
          listener(next)
        }
      }, hederaNamespace)
    },
  }
}

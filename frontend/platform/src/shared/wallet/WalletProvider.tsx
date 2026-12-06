import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { env } from '../../integrations/env'
import { forgetAccountData } from './accountData'
import { assertIntent, type ExecutedTransaction, type TransactionIntent } from './intents'
import {
  HEDERA_NETWORK,
  type SignedMessage,
  type Wallet,
  type WalletAvailability,
  type WalletDriver,
  type WalletStatus,
} from './types'

// The wallet as React state. This file is in the main bundle and stays small: the drivers load
// with import(), the real one (Reown AppKit + hedera-wallet-connect) only when someone clicks
// Connect, opens an apply screen, or reloads the page after connecting.

/**
 * Set while a session is open, so a reload knows to restore it (the session itself lives in the
 * library's storage). Without it, the driver ends any session the libraries kept.
 */
const SESSION_KEY = 'pb-wallet-session'

export const walletAvailability = (): WalletAvailability =>
  env.mocks ? 'mock' : env.reownProjectId ? 'live' : 'unconfigured'

const storage = {
  has: () => {
    try {
      return localStorage.getItem(SESSION_KEY) === '1'
    } catch {
      return false
    }
  },
  set: (on: boolean) => {
    try {
      if (on) localStorage.setItem(SESSION_KEY, '1')
      else localStorage.removeItem(SESSION_KEY)
    } catch {
      // Storage can be blocked; the session then lasts until reload.
    }
  },
}

let driverPromise: Promise<WalletDriver> | null = null

/** Loads the driver once. A failed load can be retried. */
function loadDriver(availability: WalletAvailability): Promise<WalletDriver> {
  if (availability === 'unconfigured')
    return Promise.reject(new Error('This site is not set up to connect a wallet.'))
  driverPromise ??= (
    availability === 'mock'
      ? import('./mockDriver').then((m) => m.createMockDriver())
      : import('./hederaDriver').then((m) =>
          m.createHederaDriver(env.reownProjectId, { keepSession: storage.has() }),
        )
  ).catch((error: unknown) => {
    driverPromise = null
    throw error
  })
  return driverPromise
}

const message = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback

const WalletContext = createContext<Wallet | null>(null)

export function WalletProvider({ children }: { children: ReactNode }) {
  const availability = walletAvailability()
  const [status, setStatus] = useState<WalletStatus>('idle')
  const [accountId, setAccountId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const driverRef = useRef<WalletDriver | null>(null)
  const unsubscribeRef = useRef<(() => void) | null>(null)

  const accountRef = useRef<string | null>(null)

  const applyAccount = useCallback((next: string | null) => {
    // A session that ends (Disconnect, or the wallet closing it) takes this browser's records
    // of the account with it. A reload whose session could not be restored keeps them.
    if (next === null && accountRef.current !== null) forgetAccountData()
    accountRef.current = next
    setAccountId(next)
    setStatus(next ? 'connected' : 'idle')
    setError(null)
    storage.set(next !== null)
  }, [])

  const getDriver = useCallback(async () => {
    const driver = await loadDriver(availability)
    if (driverRef.current !== driver) {
      driverRef.current = driver
      unsubscribeRef.current?.()
      unsubscribeRef.current = driver.onAccountChange(applyAccount)
    }
    return driver
  }, [availability, applyAccount])

  useEffect(() => () => unsubscribeRef.current?.(), [])

  // Reconnect on reload: only when a session was open, so other visitors never load the wallet.
  useEffect(() => {
    if (availability === 'unconfigured' || !storage.has()) return
    let cancelled = false
    setStatus('connecting')
    getDriver()
      .then((driver) => driver.restore())
      .then((restored) => {
        if (!cancelled) applyAccount(restored)
      })
      .catch(() => {
        if (!cancelled) applyAccount(null)
      })
    return () => {
      cancelled = true
    }
  }, [availability, getDriver, applyAccount])

  const connect = useCallback(async () => {
    setStatus('connecting')
    setError(null)
    try {
      const driver = await getDriver()
      const connected = await driver.connect()
      applyAccount(connected)
    } catch (e) {
      setStatus('error')
      setError(message(e, 'The wallet could not connect. Try again.'))
    }
  }, [getDriver, applyAccount])

  // The page shows the wallet as gone at once; the driver ends the session and forgets the
  // saved wallet in the background, and a Connect meanwhile waits for it.
  const disconnect = useCallback(async () => {
    applyAccount(null)
    try {
      await driverRef.current?.disconnect()
    } catch {
      // The driver already reset its side; nothing for the visitor to do.
    }
  }, [applyAccount])

  const signMessage = useCallback(
    async (text: string): Promise<SignedMessage> => {
      const driver = driverRef.current
      if (!driver || !accountId) throw new Error('Connect your wallet first.')
      return driver.signMessage(accountId, text)
    },
    [accountId],
  )

  const execute = useCallback(
    async (intent: TransactionIntent): Promise<ExecutedTransaction> => {
      const driver = driverRef.current
      if (!driver || !accountId) throw new Error('Connect your wallet first.')
      assertIntent(intent)
      return driver.execute(accountId, intent)
    },
    [accountId],
  )

  const preload = useCallback(() => {
    if (availability !== 'unconfigured') getDriver().catch(() => {})
  }, [availability, getDriver])

  const value = useMemo<Wallet>(
    () => ({
      availability,
      status,
      accountId,
      network: HEDERA_NETWORK,
      error,
      connect,
      disconnect,
      signMessage,
      execute,
      preload,
    }),
    [availability, status, accountId, error, connect, disconnect, signMessage, execute, preload],
  )

  return <WalletContext value={value}>{children}</WalletContext>
}

export function useWallet(): Wallet {
  const wallet = useContext(WalletContext)
  if (!wallet) throw new Error('useWallet needs a WalletProvider')
  return wallet
}

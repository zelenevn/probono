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
import type { PlatformConfig } from '../../integrations/platform'
import { ServiceError } from '../../integrations/platform'
import { pageDomain, signInMessage } from '../../shared/signing/message'
import { RUNNER_SESSION_KEY as STORAGE_KEY } from '../../shared/wallet/accountData'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { createSession, type RunnerSession, runnerSession } from './api'

// The web runner session. The token is kept in sessionStorage for its two hours, so a reload
// does not ask for another signature; it is never in localStorage or a cookie, so it does not
// outlive the tab or reach other tabs. It ends by the clock, a 401 from the runner, Sign out,
// a wallet disconnect or a different account, and then the page asks to sign in again.

/** The stored session if it is well formed and not yet expired; otherwise none. */
export function readStoredSession(now = Date.now()): RunnerSession | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = runnerSession.safeParse(JSON.parse(raw))
    if (parsed.success && new Date(parsed.data.expiresAt).getTime() > now) return parsed.data
    window.sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage blocked or bad JSON: sign in again.
  }
  return null
}

export function storeSession(session: RunnerSession | null) {
  try {
    if (session) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session))
    else window.sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage blocked: the session lasts until reload.
  }
}

type Ended = 'expired' | 'account_changed' | null

type SessionValue = {
  session: RunnerSession | null
  /** Why the last session ended, to explain the sign-in prompt. */
  ended: Ended
  signIn(): Promise<void>
  signingIn: boolean
  error: string | null
  signOut(): void
  /** Runs a runner call with the token; a 401 ends the session. */
  withToken<T>(run: (token: string) => Promise<T>): Promise<T>
}

const SessionContext = createContext<SessionValue | null>(null)

export function RunnerSessionProvider({
  config,
  children,
}: {
  config: PlatformConfig
  children: ReactNode
}) {
  const wallet = useWallet()
  const [session, setSessionState] = useState<RunnerSession | null>(() => readStoredSession())
  const [ended, setEnded] = useState<Ended>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const setSession = useCallback((next: RunnerSession | null) => {
    storeSession(next)
    setSessionState(next)
  }, [])

  // A different wallet account cannot use this token; a disconnect ends it too. While the
  // wallet is still reconnecting after a reload (no account yet), the stored session waits.
  const lastAccount = useRef(wallet.accountId)
  useEffect(() => {
    const previous = lastAccount.current
    lastAccount.current = wallet.accountId
    if (!session) return
    if (wallet.accountId && session.accountId !== wallet.accountId) {
      setSession(null)
      setEnded('account_changed')
    } else if (!wallet.accountId && previous) {
      setSession(null)
      setEnded(null)
    }
  }, [session, wallet.accountId, setSession])

  // End the session at expiresAt.
  useEffect(() => {
    if (!session) return
    const left = new Date(session.expiresAt).getTime() - Date.now()
    const timer = window.setTimeout(
      () => {
        setSession(null)
        setEnded('expired')
      },
      Math.max(0, Math.min(left, 2 ** 31 - 1)),
    )
    return () => window.clearTimeout(timer)
  }, [session, setSession])

  const signIn = useCallback(async () => {
    const accountId = wallet.accountId
    if (!accountId) return
    setSigningIn(true)
    setError(null)
    try {
      const message = signInMessage({ domain: pageDomain(), accountId })
      const { signatureMap } = await wallet.signMessage(message)
      const next = await createSession(config, { accountId, message, signatureMap })
      setSession(next)
      setEnded(null)
    } catch (cause) {
      setError(
        cause instanceof ServiceError
          ? `${cause.message} (${cause.code})`
          : cause instanceof Error
            ? cause.message
            : 'Sign-in failed.',
      )
    } finally {
      setSigningIn(false)
    }
  }, [config, wallet, setSession])

  const signOut = useCallback(() => {
    setSession(null)
    setEnded(null)
  }, [setSession])

  const withToken = useCallback(
    async <T,>(run: (token: string) => Promise<T>): Promise<T> => {
      if (!session) throw new ServiceError(401, 'unauthorized', 'Sign in first.')
      try {
        return await run(session.token)
      } catch (cause) {
        if (cause instanceof ServiceError && cause.status === 401) {
          setSession(null)
          setEnded('expired')
        }
        throw cause
      }
    },
    [session, setSession],
  )

  const value = useMemo(
    () => ({ session, ended, signIn, signingIn, error, signOut, withToken }),
    [session, ended, signIn, signingIn, error, signOut, withToken],
  )
  return <SessionContext value={value}>{children}</SessionContext>
}

export function useRunnerSession(): SessionValue {
  const value = useContext(SessionContext)
  if (!value) throw new Error('useRunnerSession needs a RunnerSessionProvider')
  return value
}

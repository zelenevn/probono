import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import type { PlatformConfig } from '../../integrations/platform'
import { ServiceError } from '../../integrations/platform'
import { pageDomain, signInMessage } from '../../shared/signing/message'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { createSession, type RunnerSession } from './api'

// The web runner session. The token lives in this React state only: never in localStorage,
// sessionStorage or a cookie, so closing or reloading the tab signs the lab out. It lasts two
// hours; when it ends (by the clock, or a 401 from the runner) the page asks to sign in again.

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
  const [session, setSession] = useState<RunnerSession | null>(null)
  const [ended, setEnded] = useState<Ended>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // A different wallet account cannot use this token.
  useEffect(() => {
    if (session && session.accountId !== wallet.accountId) {
      setSession(null)
      setEnded('account_changed')
    }
  }, [session, wallet.accountId])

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
  }, [session])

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
  }, [config, wallet])

  const signOut = useCallback(() => {
    setSession(null)
    setEnded(null)
  }, [])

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
    [session],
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

import { useEffect, useRef } from 'react'

/**
 * Prefills an account field with the connected wallet account. It never overwrites what the
 * applicant typed: only an empty field, or one still holding the previous prefill, changes.
 */
export function usePrefillAccount(
  accountId: string | null,
  current: string,
  set: (value: string) => void,
) {
  const lastPrefill = useRef<string | null>(null)
  useEffect(() => {
    if (!accountId || accountId === lastPrefill.current) return
    if (current === '' || current === lastPrefill.current) set(accountId)
    lastPrefill.current = accountId
  }, [accountId, current, set])
}

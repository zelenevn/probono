import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { readHederaAccounts } from '../../integrations/ens'
import { env } from '../../integrations/env'
import { modelIds, modelsUrl } from './autofill'

/**
 * Keeps a field on a suggestion until the applicant types their own value: only an empty field,
 * or one still holding the previous suggestion, follows it.
 */
export function useSuggestion(suggestion: string, current: string, set: (value: string) => void) {
  const last = useRef<string | null>(null)
  useEffect(() => {
    if (suggestion === last.current) return
    if (current === '' || current === last.current) set(suggestion)
    last.current = suggestion
  }, [suggestion, current, set])
}

export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return settled
}

const SAMPLE_MODELS = ['llama3.2:3b', 'qwen2.5:7b']

/** The models a gateway lists at GET {endpoint}/models, read once the address stops changing. */
export function useGatewayModels(endpoint: string) {
  const url = modelsUrl(useDebounced(endpoint, 600))
  return useQuery({
    queryKey: ['applications', 'gateway-models', url],
    enabled: url !== null,
    retry: false,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (url === null) return []
      // Sample data answers for the example addresses, so the form can be tried offline.
      if (env.mocks && /(^|\.)example\.(org|com)$/.test(new URL(url).hostname)) return SAMPLE_MODELS
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort)
      const timer = setTimeout(abort, 6000)
      try {
        const res = await fetch(url, { signal: controller.signal })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const ids = modelIds(await res.json())
        if (!ids) throw new Error('not a model list')
        return ids
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
      }
    },
  })
}

/**
 * Whether a name already points to a Hedera account in ENS, read once it stops changing. The
 * platform also refuses a name another open application has asked for; that it checks on submit.
 */
export function useNameTaken(ensName: string | null) {
  const name = useDebounced(ensName, 500)
  return useQuery({
    queryKey: ['applications', 'name-taken', name],
    enabled: name !== null,
    retry: false,
    staleTime: 30_000,
    queryFn: async () => {
      if (name === null) return false
      if (env.mocks) return name.startsWith('taken.')
      const { accounts } = await readHederaAccounts([name])
      return accounts.get(name) != null
    },
  })
}

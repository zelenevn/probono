import { useCallback, useState } from 'react'
import type { Uploaded } from './api'
import type { GrantDraft } from './plan'

// What this browser has done for each grant it opened: the draft (title, spec, plan, deadlines)
// and the uploads and transactions so far. Saved in localStorage so a reload can finish the
// steps; it holds no keys and no session token (the token stays in memory, see session.tsx).

export type GrantProgress = {
  grantId: string
  /** The grant account the web runner created. */
  accountId?: string
  /** Missing for a grant opened elsewhere: only its result steps can run here. */
  draft?: GrantDraft
  spec?: Uploaded
  requestTx?: string
  report?: Uploaded
  resultTx?: string
}

const KEY = 'pb-lab-workspace'

type Store = Record<string, GrantProgress>

function read(): Store {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? (JSON.parse(raw) as Store) : {}
  } catch {
    return {}
  }
}

function write(store: Store) {
  try {
    localStorage.setItem(KEY, JSON.stringify(store))
  } catch {
    // Blocked or full storage: progress then lasts until reload.
  }
}

export function useProgress() {
  const [store, setStore] = useState<Store>(read)
  const save = useCallback((grantId: string, patch: Partial<GrantProgress>) => {
    setStore((current) => {
      const previous = current[grantId]
      const next = { ...current, [grantId]: { ...previous, ...patch, grantId } }
      write(next)
      return next
    })
  }, [])
  return { progress: store, save }
}

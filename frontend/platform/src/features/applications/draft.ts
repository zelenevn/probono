// The application form as typed so far, kept in sessionStorage so a reload (F5) in this tab
// does not wipe it. Closing the tab drops it. Storage can be blocked: every access is guarded
// and a failure only means the form starts empty.

/** The saved values for the fields of `empty`; anything else in storage is ignored. */
export function readDraft<F extends Record<string, string>>(
  key: string,
  empty: F,
  storage: Storage | undefined = safeStorage(),
): F {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(key) ?? 'null')
    if (typeof parsed !== 'object' || parsed === null) return empty
    const saved = parsed as Record<string, unknown>
    const draft: Record<string, string> = { ...empty }
    for (const name of Object.keys(empty)) {
      const value = saved[name]
      if (typeof value === 'string') draft[name] = value
    }
    return draft as F
  } catch {
    return empty
  }
}

export function saveDraft(
  key: string,
  form: Record<string, string>,
  storage: Storage | undefined = safeStorage(),
) {
  try {
    storage?.setItem(key, JSON.stringify(form))
  } catch {
    // Blocked or full: the form still works, it just does not survive a reload.
  }
}

export function clearDraft(key: string, storage: Storage | undefined = safeStorage()) {
  try {
    storage?.removeItem(key)
  } catch {
    // Blocked: nothing was saved either.
  }
}

function safeStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage
  } catch {
    return undefined
  }
}

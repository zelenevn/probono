// What the platform keeps in this browser for the connected account: the applications sent
// from here, the application forms typed so far and the web runner's sign-in. A disconnect
// forgets all of it, so the next wallet (or the next person at this computer) does not see the
// last one's lab name, applications or forms.

/** localStorage: ids of applications sent from this browser, each with its account. */
export const APPLICATIONS_KEY = 'probono.applications'
/** sessionStorage: an application form typed so far, one key per role. */
export const DRAFT_KEY_PREFIX = 'probono.apply.'
/** sessionStorage: the web runner session token. */
export const RUNNER_SESSION_KEY = 'probono.runner-session'

const storageOf = (name: 'localStorage' | 'sessionStorage'): Storage | null => {
  try {
    return typeof window === 'undefined' ? null : window[name]
  } catch {
    // Reading it throws where storage is blocked.
    return null
  }
}

export function forgetAccountData(
  local: Storage | null = storageOf('localStorage'),
  session: Storage | null = storageOf('sessionStorage'),
) {
  try {
    local?.removeItem(APPLICATIONS_KEY)
  } catch {
    // Blocked: nothing was saved.
  }
  try {
    if (!session) return
    const keys: string[] = []
    for (let i = 0; i < session.length; i++) {
      const key = session.key(i)
      if (key?.startsWith(DRAFT_KEY_PREFIX) || key === RUNNER_SESSION_KEY) keys.push(key)
    }
    for (const key of keys) session.removeItem(key)
  } catch {
    // Blocked: nothing was saved.
  }
}

// Ids of applications sent from this browser, so the status card survives a reload even before
// the wallet reconnects. Storage can be blocked (private windows, policies): every access is
// guarded and a failure only means the list starts empty.

const KEY = 'probono.applications'
const MAX = 20

export type RememberedApplication = { id: string; role: string; at: string }

const isRemembered = (value: unknown): value is RememberedApplication =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as RememberedApplication).id === 'string' &&
  typeof (value as RememberedApplication).role === 'string' &&
  typeof (value as RememberedApplication).at === 'string'

/** Newest first. */
export function rememberedApplications(storage: Storage | undefined = safeStorage()) {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter(isRemembered) : []
  } catch {
    return []
  }
}

export function rememberApplication(
  entry: Omit<RememberedApplication, 'at'>,
  storage: Storage | undefined = safeStorage(),
  now = new Date(),
) {
  try {
    const rest = rememberedApplications(storage).filter((a) => a.id !== entry.id)
    const next = [{ ...entry, at: now.toISOString() }, ...rest].slice(0, MAX)
    storage?.setItem(KEY, JSON.stringify(next))
  } catch {
    // Blocked or full: the server list after connecting still finds the application.
  }
}

function safeStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

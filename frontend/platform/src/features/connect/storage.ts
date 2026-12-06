// What this browser did for a pairing, so a reload continues where it stopped: the transaction
// that created the agent's account and the account it made. Kept per code in localStorage; the
// pairing itself always comes from the service.

const KEY = 'probono.connect'

export type LocalPairing = { transactionId: string; accountId: string | null }

function readAll(): Record<string, LocalPairing> {
  try {
    const raw = localStorage.getItem(KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, LocalPairing>) : {}
  } catch {
    return {}
  }
}

export const readLocal = (code: string): LocalPairing | null => readAll()[code] ?? null

export function saveLocal(code: string, value: LocalPairing) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readAll(), [code]: value }))
  } catch {
    // Storage blocked: the page still works, a reload just cannot resume the attach step.
  }
}

// Applications linked to a pairing from this browser: their agents were connected by pairing, so
// the plugin needs only `role` (features/agent/pluginSettings.ts).
const PAIRED = 'probono.connect.applications'

export function rememberPairedApplication(applicationId: string) {
  try {
    const ids = new Set(pairedApplications())
    ids.add(applicationId)
    localStorage.setItem(PAIRED, JSON.stringify([...ids]))
  } catch {
    // Storage blocked: the full settings block shows instead.
  }
}

function pairedApplications(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PAIRED) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

export const isPairedApplication = (applicationId: string) =>
  pairedApplications().includes(applicationId)

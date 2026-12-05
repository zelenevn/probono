export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class OpeningBusyError extends Error {
  override name = 'OpeningBusyError'
}

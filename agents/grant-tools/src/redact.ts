const derPrivateKey =
  /(?:302e020100300506032b657004220420|3030020100300706052b8104000a04220420)[0-9a-f]{64}/gi

export const REDACTED = '[redacted]'

export function redactText(text: string, secrets: readonly string[]): string {
  let clean = text.replace(derPrivateKey, REDACTED)
  for (const secret of secrets) {
    if (secret) clean = clean.split(secret).join(REDACTED)
  }
  return clean
}

export function redactValue<T>(value: T, secrets: readonly string[]): T {
  return JSON.parse(redactText(JSON.stringify(value), secrets)) as T
}

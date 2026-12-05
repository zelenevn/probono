const namePattern = /^[A-Z][A-Z0-9_]*$/
const valuePattern = /^[A-Za-z0-9_.:/@+=,-]*$/

export type EnvEntry = readonly [name: string, value: string]

export function renderEnvFile(entries: readonly EnvEntry[]): string {
  const seen = new Set<string>()
  const lines = entries.map(([name, value]) => {
    if (!namePattern.test(name)) throw new Error(`env name ${name} is not UPPER_SNAKE_CASE`)
    if (seen.has(name)) throw new Error(`env name ${name} is given twice`)
    if (!valuePattern.test(value)) {
      throw new Error(`the value of ${name} holds a character an env file cannot carry as is`)
    }
    seen.add(name)
    return `${name}=${value}`
  })
  return `${lines.join('\n')}\n`
}

export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === '' || line.startsWith('#')) return
    const equals = line.indexOf('=')
    const name = line.slice(0, equals)
    if (equals < 1 || !namePattern.test(name)) {
      throw new Error(`env file line ${index + 1} is not NAME=value`)
    }
    values[name] = line.slice(equals + 1)
  })
  return values
}

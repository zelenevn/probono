import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

export const packageRoot = join(import.meta.dirname, '..', '..')
const fixturesRoot = join(packageRoot, 'fixtures')

export type Fixture = {
  path: string
  type: string
  expected: 'ok' | string
  value: unknown
}

function jsonFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return jsonFiles(full)
    return entry.name.endsWith('.json') ? [full] : []
  })
}

export function loadFixtures(): Fixture[] {
  return readdirSync(fixturesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((typeDir) =>
      jsonFiles(join(fixturesRoot, typeDir.name)).map((file) => {
        const [, kind, reason] = relative(fixturesRoot, file).split('/')
        return {
          path: relative(fixturesRoot, file),
          type: typeDir.name,
          expected: kind === 'valid' ? 'ok' : (reason ?? 'missing'),
          value: JSON.parse(readFileSync(file, 'utf8')),
        }
      }),
    )
}

export function readPackageJson(path: string): unknown {
  return JSON.parse(readFileSync(join(packageRoot, path), 'utf8'))
}

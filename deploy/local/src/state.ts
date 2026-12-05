import { access, chmod, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export type StackPaths = {
  root: string
  envFile: string
  stateDir: string
  ledgerFile: string
  namesFile: string
  pricesFile: string
  mandateFile: string
  donationsFile: string
  grantKeysDir: string
  recordsDir: string
  runsDir: string
}

export const stackRoot = resolve(import.meta.dirname, '..')
export const repoRoot = resolve(stackRoot, '..', '..')

export function stackPaths(root: string = stackRoot): StackPaths {
  const stateDir = join(root, '.state')
  return {
    root,
    envFile: join(root, '.env'),
    stateDir,
    ledgerFile: join(stateDir, 'ledger.json'),
    namesFile: join(stateDir, 'names.json'),
    pricesFile: join(stateDir, 'prices.json'),
    mandateFile: join(stateDir, 'mandate.json'),
    donationsFile: join(stateDir, 'donations', 'donations.json'),
    grantKeysDir: join(stateDir, 'grant-keys'),
    recordsDir: join(stateDir, 'records'),
    runsDir: join(stateDir, 'runs'),
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function assertNoEnvironment(paths: StackPaths): Promise<void> {
  for (const path of [paths.envFile, paths.stateDir]) {
    if (await exists(path)) {
      throw new Error(
        `${path} exists: an environment was already set up. Run ./teardown.sh first; setup never reuses or overwrites one`,
      )
    }
  }
}

export async function environmentExists(paths: StackPaths): Promise<boolean> {
  return (await exists(paths.envFile)) || (await exists(paths.stateDir))
}

export async function writePrivateFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, path)
}

export async function writePublicFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode: 0o644 })
  await chmod(temporary, 0o644)
  await rename(temporary, path)
}

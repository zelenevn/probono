import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import type { TestProject } from 'vitest/node'

const IMAGE = 'postgres:17-alpine'
const LABEL = 'probono.test=policy-signer-db'
const READY_TIMEOUT_MS = 60_000

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string
    signerPassword: string
  }
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim()
}

async function waitUntilReady(url: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  for (;;) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2_000 })
    try {
      await client.connect()
      await client.query('SELECT 1')
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await sleep(500)
    } finally {
      await client.end().catch(() => undefined)
    }
  }
}

export default async function setup(project: TestProject): Promise<() => void> {
  const password = randomBytes(16).toString('hex')
  const container = docker(
    'run',
    '--detach',
    '--rm',
    '--label',
    LABEL,
    '--env',
    'POSTGRES_USER=signer',
    '--env',
    `POSTGRES_PASSWORD=${password}`,
    '--env',
    'POSTGRES_DB=signer',
    '--publish',
    '127.0.0.1::5432',
    IMAGE,
  )
  const remove = () => {
    docker('rm', '--force', '--volumes', container)
  }
  try {
    const port = docker('port', container, '5432/tcp').split(':').at(-1)
    const url = `postgres://signer:${password}@127.0.0.1:${port}/signer`
    await waitUntilReady(url)
    const signerPassword = randomBytes(16).toString('hex')
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query('CREATE ROLE policy_signer LOGIN')
      await admin.query(
        `ALTER ROLE policy_signer WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${signerPassword}'`,
      )
      await admin.query('ALTER ROLE policy_signer SET search_path = policy_signer')
    } finally {
      await admin.end()
    }
    project.provide('postgresUrl', url)
    project.provide('signerPassword', signerPassword)
  } catch (error) {
    remove()
    throw error
  }
  return remove
}

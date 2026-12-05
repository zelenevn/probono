import { execFile, spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import postgres from 'postgres'
import type { TestProject } from 'vitest/node'

const run = promisify(execFile)
const IMAGE = 'postgres:17-alpine'
const READY_WITHIN_MS = 90_000
const ADMIN_PASSWORD = 'adminpw0123456789abcdef'
const PLATFORM_API_PASSWORD = 'platformapi0123456789abcdef'
const SETUP_SCRIPT = resolve(import.meta.dirname, '../../../../deploy/dokploy/db-setup/setup.sh')

declare module 'vitest' {
  export interface ProvidedContext {
    adminDatabaseUrl: string
    platformApiPassword: string
  }
}

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run('docker', args)
  return stdout.trim()
}

async function waitUntilReady(url: string): Promise<void> {
  const deadline = Date.now() + READY_WITHIN_MS
  for (;;) {
    const sql = postgres(url, { max: 1, connect_timeout: 2, onnotice: () => undefined })
    try {
      await sql`select 1`
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((done) => setTimeout(done, 300))
    } finally {
      await sql.end({ timeout: 1 })
    }
  }
}

function runSetup(id: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(
      'docker',
      [
        'exec',
        '--interactive',
        '--env',
        'PROBONO_DB_HOST=127.0.0.1',
        '--env',
        `PROBONO_DB_ADMIN_PASSWORD=${ADMIN_PASSWORD}`,
        '--env',
        `PROBONO_DB_PLATFORM_API_PASSWORD=${PLATFORM_API_PASSWORD}`,
        id,
        'sh',
        '-s',
      ],
      { stdio: ['pipe', 'ignore', 'inherit'] },
    )
    createReadStream(SETUP_SCRIPT).pipe(child.stdin)
    child.on('error', fail)
    child.on('exit', (code) =>
      code === 0 ? done() : fail(new Error(`db-setup exited with ${code}`)),
    )
  })
}

export default async function setup(project: TestProject) {
  const id = await docker(
    'run',
    '--detach',
    '--rm',
    '--label',
    'probono.test=platform-api-db',
    '--env',
    'POSTGRES_USER=probono_admin',
    '--env',
    `POSTGRES_PASSWORD=${ADMIN_PASSWORD}`,
    '--env',
    'POSTGRES_DB=probono',
    '--publish',
    '127.0.0.1::5432',
    IMAGE,
  )
  const remove = async () => {
    await docker('rm', '--force', '--volumes', id)
  }
  try {
    const address = (await docker('port', id, '5432/tcp')).split('\n')[0] ?? ''
    const port = address.slice(address.lastIndexOf(':') + 1)
    const url = `postgres://probono_admin:${ADMIN_PASSWORD}@127.0.0.1:${port}/postgres`
    await waitUntilReady(url)
    await runSetup(id)
    project.provide('adminDatabaseUrl', url)
    project.provide('platformApiPassword', PLATFORM_API_PASSWORD)
  } catch (error) {
    await remove()
    throw error
  }
  return remove
}

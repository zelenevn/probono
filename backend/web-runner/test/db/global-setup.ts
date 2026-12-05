import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import postgres from 'postgres'
import type { TestProject } from 'vitest/node'

const run = promisify(execFile)
const IMAGE = 'postgres:17-alpine'
const READY_WITHIN_MS = 90_000

declare module 'vitest' {
  export interface ProvidedContext {
    adminDatabaseUrl: string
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

export default async function setup(project: TestProject) {
  const id = await docker(
    'run',
    '--detach',
    '--rm',
    '--label',
    'probono.test=web-runner-db',
    '--env',
    'POSTGRES_USER=test',
    '--env',
    'POSTGRES_PASSWORD=test',
    '--env',
    'POSTGRES_DB=test',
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
    const url = `postgres://test:test@127.0.0.1:${port}/test`
    await waitUntilReady(url)
    project.provide('adminDatabaseUrl', url)
  } catch (error) {
    await remove()
    throw error
  }
  return remove
}

import { parseArgs } from 'node:util'
import type { NameResolver, Namespace } from '@probono/tools'
import type { ApplicationRecord, Decision, Role } from './application-store.ts'
import { errorMessage, HttpError, isRecord } from './http.ts'

export type AdminApi = {
  list(): Promise<ApplicationRecord[]>
  decide(id: string, decision: Decision): Promise<unknown>
}

export type Admitted = { ok: boolean; output: string }

export type AdminDeps = {
  api: AdminApi
  resolveName: NameResolver
  admit: (args: string[]) => Promise<Admitted>
  sleep: (ms: number) => Promise<void>
  stdout: (line: string) => void
  stderr: (line: string) => void
  waitTries?: number
  waitMs?: number
}

const namespaces: Record<Role, Namespace> = { lab: 'labs', donor: 'donors', provider: 'providers' }
const sentTransaction = /Sent https:\/\/sepolia\.etherscan\.io\/tx\/(0x[0-9a-f]{64})/
const DEFAULT_WAIT_TRIES = 36
const DEFAULT_WAIT_MS = 5_000

const usage = `Usage:
  npm run admin -- list
  npm run admin -- show <id>
  npm run admin -- reject <id> --reason <text>
  npm run admin -- approve <id> [--dry-run]`

class CommandError extends Error {
  override name = 'CommandError'
}

function fail(detail: string): never {
  throw new CommandError(detail)
}

async function find(deps: AdminDeps, id: string | undefined): Promise<ApplicationRecord> {
  if (!id) fail('missing <id>')
  const record = (await deps.api.list()).find((entry) => entry.id === id)
  if (!record) fail(`no application ${id}`)
  return record
}

function admitArgs(record: ApplicationRecord, dryRun: boolean): string[] {
  const args = ['admit', namespaces[record.role], record.label, '--account', record.agentAccount]
  if (record.role === 'provider') {
    args.push('--endpoint', `openai=${record.form.endpoint ?? ''}`)
    args.push('--models', record.form.models ?? '', '--status', 'active')
  }
  if (dryRun) args.push('--dry-run')
  return args
}

function report(deps: AdminDeps, done: string[], notDone: string[]): void {
  deps.stderr(`done: ${done.length > 0 ? done.join('; ') : 'nothing'}`)
  deps.stderr(`not done: ${notDone.join('; ')}`)
}

async function waitForName(deps: AdminDeps, record: ApplicationRecord): Promise<boolean> {
  const tries = deps.waitTries ?? DEFAULT_WAIT_TRIES
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (attempt > 0) await deps.sleep(deps.waitMs ?? DEFAULT_WAIT_MS)
    try {
      const resolved = await deps.resolveName(record.ensName, namespaces[record.role])
      if (resolved?.account === record.agentAccount) return true
    } catch (error) {
      deps.stderr(`reading ${record.ensName} failed, trying again: ${errorMessage(error)}`)
    }
  }
  return false
}

async function approve(deps: AdminDeps, id: string | undefined, dryRun: boolean): Promise<number> {
  const record = await find(deps, id)
  if (record.status !== 'submitted' && record.status !== 'approved') {
    fail(`application ${record.id} is ${record.status}; only submitted or approved can be approved`)
  }
  const resolved = await deps.resolveName(record.ensName, namespaces[record.role])
  if (resolved) {
    report(deps, [], [`${record.ensName} already resolves to ${resolved.account}; nothing changed`])
    return 1
  }
  deps.stdout(`${record.ensName} is free`)
  const done: string[] = []
  if (dryRun) {
    deps.stdout(`dry run: would mark ${record.id} approved`)
  } else if (record.status === 'submitted') {
    await deps.api.decide(record.id, { decision: 'approve' })
    done.push(`${record.id} marked approved`)
    deps.stdout(`${record.id} marked approved`)
  }
  const admitted = await deps.admit(admitArgs(record, dryRun))
  if (!admitted.ok) {
    report(deps, done, [
      `the name ${record.ensName} was not admitted in ENS; see the registrar output above`,
    ])
    return 1
  }
  if (dryRun) {
    deps.stdout('dry run: the ENS write was simulated; nothing changed')
    return 0
  }
  const transaction = sentTransaction.exec(admitted.output)?.[1]
  if (!transaction) {
    report(deps, done, ['no ENS transaction was found in the registrar output; check ENS by hand'])
    return 1
  }
  done.push(`${record.ensName} admitted in ENS with ${transaction}`)
  if (!(await waitForName(deps, record))) {
    report(deps, done, [
      `${record.ensName} does not yet resolve to ${record.agentAccount}; not marked name_issued`,
    ])
    return 1
  }
  try {
    await deps.api.decide(record.id, { decision: 'name_issued', ensTransaction: transaction })
  } catch (error) {
    report(deps, done, [`marking ${record.id} name_issued failed: ${errorMessage(error)}`])
    return 1
  }
  deps.stdout(`${record.id} marked name_issued with ${transaction}`)
  return 0
}

function line(record: ApplicationRecord): string {
  return `${record.id}  ${record.status.padEnd(11)}  ${record.role.padEnd(8)}  ${record.ensName}  agent=${record.agentAccount}  owner=${record.ownerAccount}  ${record.submittedAt}`
}

export async function runAdmin(argv: string[], deps: AdminDeps): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { reason: { type: 'string' }, 'dry-run': { type: 'boolean' } },
    })
    const [command, id] = positionals
    switch (command) {
      case undefined:
        deps.stdout(usage)
        return 0
      case 'list': {
        const records = await deps.api.list()
        if (records.length === 0) deps.stdout('no applications')
        for (const record of records) deps.stdout(line(record))
        return 0
      }
      case 'show':
        deps.stdout(JSON.stringify(await find(deps, id), null, 2))
        return 0
      case 'reject': {
        const reason = values.reason?.trim()
        if (!reason) fail('reject needs --reason')
        const record = await find(deps, id)
        await deps.api.decide(record.id, { decision: 'reject', reason })
        deps.stdout(`${record.id} marked rejected`)
        return 0
      }
      case 'approve':
        return await approve(deps, id, values['dry-run'] === true)
      default:
        fail(`unknown command ${command}\n${usage}`)
    }
  } catch (error) {
    deps.stderr(`Error: ${errorMessage(error)}`)
    return 1
  }
}

export type AdminApiOptions = { url: string; token: string; fetch?: typeof fetch }

async function answer(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const code = isRecord(body) && typeof body.error === 'string' ? body.error : 'http_error'
    const detail = isRecord(body) && typeof body.detail === 'string' ? body.detail : ''
    throw new HttpError(response.status, code, `${response.status} ${code}: ${detail}`)
  }
  return body
}

export function adminApi(options: AdminApiOptions): AdminApi {
  const base = options.url.replace(/\/+$/, '')
  const fetchImpl = options.fetch ?? fetch
  const headers = { authorization: `Bearer ${options.token}` }
  return {
    async list() {
      const body = await answer(await fetchImpl(`${base}/admin/applications`, { headers }))
      if (!isRecord(body) || !Array.isArray(body.applications)) {
        throw new Error('the platform API answered without applications')
      }
      return body.applications as ApplicationRecord[]
    },
    async decide(id, decision) {
      return answer(
        await fetchImpl(`${base}/admin/applications/${id}/decision`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(decision),
        }),
      )
    },
  }
}

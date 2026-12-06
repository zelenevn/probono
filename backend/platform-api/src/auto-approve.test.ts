import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NameResolver } from '@probono/tools'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Admitted } from './admin-command.ts'
import { type ApplicationRecord, ApplicationStore, type Role } from './application-store.ts'
import { autoApprover } from './auto-approve.ts'

const NOW = Date.parse('2026-12-05T10:01:00.000Z')
const namespaceOf: Record<Role, string> = { lab: 'labs', donor: 'donors', provider: 'providers' }

function record(id: string, role: Role, overrides: Partial<ApplicationRecord> = {}) {
  const label = `${role}-${id.slice(-2)}`
  const form: Record<string, string> = { label, agentAccount: '0.0.1002' }
  if (role === 'provider') {
    form.endpoint = 'https://provider.example/v1'
    form.models = 'llama-3,qwen-2'
  }
  const value: ApplicationRecord = {
    id,
    role,
    status: 'submitted',
    ensName: `${label}.${namespaceOf[role]}.probono.eth`,
    label,
    agentAccount: '0.0.1002',
    ownerAccount: '0.0.1001',
    ownerKeyOnAgentAccount: false,
    form,
    submittedAt: '2026-12-05T10:00:00.000Z',
    approvedAt: null,
    nameIssuedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    ensTransaction: null,
    signedWith: 'wallet',
    ...overrides,
  }
  return value
}

const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

let store: ApplicationStore
let issued: Map<string, string>
let admitted: string[][]
let logs: string[]
let admitOk: boolean
let running: number
let maxRunning: number

async function seed(...records: ApplicationRecord[]) {
  for (const entry of records) await store.add(entry, () => undefined)
}

function approver() {
  const resolveName: NameResolver = async (name) => {
    const account = issued.get(name)
    return account ? { account, status: 'active' } : null
  }
  const admit = async (args: string[]): Promise<Admitted> => {
    running += 1
    maxRunning = Math.max(maxRunning, running)
    await new Promise((done) => setTimeout(done, 5))
    running -= 1
    admitted.push(args)
    if (!admitOk) return { ok: false, output: 'registrar failed' }
    const [, namespace, label, , account] = args
    issued.set(`${label}.${namespace}.probono.eth`, account ?? '')
    return { ok: true, output: `Sent https://sepolia.etherscan.io/tx/${tx(admitted.length)}\n` }
  }
  return autoApprover({
    store,
    resolveName,
    admit,
    now: () => NOW,
    sleep: async () => undefined,
    log: (line) => logs.push(line),
    waitTries: 2,
  })
}

beforeEach(async () => {
  store = new ApplicationStore(join(await mkdtemp(join(tmpdir(), 'auto-approve-')), 'a.json'))
  issued = new Map()
  admitted = []
  logs = []
  admitOk = true
  running = 0
  maxRunning = 0
})

describe('autoApprover', () => {
  it.each<Role>(['lab', 'donor', 'provider'])(
    'approves a submitted %s application and issues its name',
    async (role) => {
      await seed(record('app-00000000000000a1', role))
      await approver().approve('app-00000000000000a1')
      const saved = await store.get('app-00000000000000a1')
      expect(saved).toMatchObject({
        status: 'name_issued',
        approvedAt: new Date(NOW).toISOString(),
        nameIssuedAt: new Date(NOW).toISOString(),
        ensTransaction: tx(1),
      })
      expect(admitted[0]?.slice(0, 5)).toEqual([
        'admit',
        namespaceOf[role],
        `${role}-a1`,
        '--account',
        '0.0.1002',
      ])
    },
  )

  it('passes the provider endpoint and models to the registrar', async () => {
    await seed(record('app-00000000000000a1', 'provider'))
    await approver().approve('app-00000000000000a1')
    expect(admitted[0]).toEqual([
      'admit',
      'providers',
      'provider-a1',
      '--account',
      '0.0.1002',
      '--endpoint',
      'openai=https://provider.example/v1',
      '--models',
      'llama-3,qwen-2',
      '--status',
      'active',
    ])
  })

  it('leaves the application approved and logs why when the registrar fails', async () => {
    admitOk = false
    await seed(record('app-00000000000000a1', 'lab'))
    await approver().approve('app-00000000000000a1')
    expect((await store.get('app-00000000000000a1'))?.status).toBe('approved')
    expect(logs.join('\n')).toMatch(/auto-approve app-00000000000000a1 failed/)
    expect(logs.join('\n')).toMatch(/was not admitted in ENS/)
  })

  it('never throws, even for an unknown application', async () => {
    await expect(approver().approve('app-00000000000000ff')).resolves.toBeUndefined()
    expect(logs.join('\n')).toMatch(/no application app-00000000000000ff/)
  })

  it('runs one approval at a time so ENS transactions do not overlap', async () => {
    await seed(record('app-00000000000000a1', 'lab'), record('app-00000000000000a2', 'donor'))
    const auto = approver()
    await Promise.all([auto.approve('app-00000000000000a1'), auto.approve('app-00000000000000a2')])
    expect(maxRunning).toBe(1)
    expect((await store.get('app-00000000000000a1'))?.status).toBe('name_issued')
    expect((await store.get('app-00000000000000a2'))?.status).toBe('name_issued')
  })

  it('sweeps the applications still submitted or approved, and only those', async () => {
    await seed(
      record('app-00000000000000a1', 'lab'),
      record('app-00000000000000a2', 'donor', { status: 'approved' }),
      record('app-00000000000000a3', 'provider', { status: 'rejected' }),
      record('app-00000000000000a4', 'lab', { status: 'name_issued' }),
    )
    await approver().sweep()
    expect(admitted.map((args) => args[2])).toEqual(['lab-a1', 'donor-a2'])
    expect((await store.get('app-00000000000000a1'))?.status).toBe('name_issued')
    expect((await store.get('app-00000000000000a2'))?.status).toBe('name_issued')
    expect((await store.get('app-00000000000000a3'))?.status).toBe('rejected')
  })
})

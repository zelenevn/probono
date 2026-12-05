import { describe, expect, it } from 'vitest'
import { type AdminApi, type AdminDeps, runAdmin } from './admin-command.ts'
import type { ApplicationRecord, Decision } from './application-store.ts'
import { HttpError } from './http.ts'

const TX = `0x${'ab'.repeat(32)}`

function record(overrides: Partial<ApplicationRecord> = {}): ApplicationRecord {
  return {
    id: 'app-00000000000000aa',
    role: 'lab',
    status: 'submitted',
    ensName: 'amr-lab.labs.probono.eth',
    label: 'amr-lab',
    agentAccount: '0.0.1002',
    ownerAccount: '0.0.1001',
    ownerKeyOnAgentAccount: false,
    form: { label: 'amr-lab', agentAccount: '0.0.1002' },
    submittedAt: '2026-12-05T10:01:00.000Z',
    approvedAt: null,
    nameIssuedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    ensTransaction: null,
    signedWith: 'wallet',
    ...overrides,
  }
}

type Fixture = {
  records?: ApplicationRecord[]
  resolves?: Array<string | null>
  admitOutput?: string
  admitOk?: boolean
  failDecision?: Decision['decision']
}

function setup(fixture: Fixture = {}) {
  const records = fixture.records ?? [record()]
  const decisions: Array<{ id: string; decision: Decision }> = []
  const admitted: string[][] = []
  const out: string[] = []
  const resolves = [...(fixture.resolves ?? [null])]
  const api: AdminApi = {
    list: async () => records,
    decide: async (id, decision) => {
      if (fixture.failDecision === decision.decision) {
        throw new HttpError(502, 'internal_error', 'the platform API is down')
      }
      decisions.push({ id, decision })
      const found = records.find((entry) => entry.id === id)
      if (!found) throw new HttpError(404, 'unknown_application', 'no such application')
      if (decision.decision === 'approve') found.status = 'approved'
      if (decision.decision === 'reject') found.status = 'rejected'
      if (decision.decision === 'ens_transaction') found.ensTransaction = decision.ensTransaction
      if (decision.decision === 'name_issued') {
        found.status = 'name_issued'
        found.ensTransaction = decision.ensTransaction ?? found.ensTransaction
      }
      return found
    },
  }
  const deps: AdminDeps = {
    api,
    resolveName: async () => {
      const next = resolves.length > 1 ? resolves.shift() : resolves[0]
      return next ? { account: next, status: 'active' } : null
    },
    admit: async (args) => {
      admitted.push(args)
      return {
        ok: fixture.admitOk ?? true,
        output: fixture.admitOutput ?? `Sent https://sepolia.etherscan.io/tx/${TX}\nMined`,
      }
    },
    sleep: async () => undefined,
    stdout: (line) => out.push(line),
    stderr: (line) => out.push(`! ${line}`),
    waitTries: 3,
  }
  return { deps, decisions, admitted, out }
}

describe('the admin command', () => {
  it('lists and shows applications', async () => {
    const { deps, out } = setup()
    await expect(runAdmin(['list'], deps)).resolves.toBe(0)
    expect(out.join('\n')).toContain('app-00000000000000aa')
    expect(out.join('\n')).toContain('amr-lab.labs.probono.eth')
    await expect(runAdmin(['show', 'app-00000000000000aa'], deps)).resolves.toBe(0)
    expect(out.join('\n')).toContain('"ownerAccount": "0.0.1001"')
    await expect(runAdmin(['show', 'app-0000000000000000'], deps)).resolves.toBe(1)
  })

  it('rejects with a reason', async () => {
    const { deps, decisions } = setup()
    await expect(runAdmin(['reject', 'app-00000000000000aa'], deps)).resolves.toBe(1)
    await expect(
      runAdmin(['reject', 'app-00000000000000aa', '--reason', 'not a lab'], deps),
    ).resolves.toBe(0)
    expect(decisions).toEqual([
      { id: 'app-00000000000000aa', decision: { decision: 'reject', reason: 'not a lab' } },
    ])
  })

  it('approves: marks approved, admits the name, waits for it, marks it issued', async () => {
    const { deps, decisions, admitted, out } = setup({ resolves: [null, null, '0.0.1002'] })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], deps)).resolves.toBe(0)
    expect(admitted).toEqual([['admit', 'labs', 'amr-lab', '--account', '0.0.1002']])
    expect(decisions.map((entry) => entry.decision)).toEqual([
      { decision: 'approve' },
      { decision: 'ens_transaction', ensTransaction: TX },
      { decision: 'name_issued', ensTransaction: TX },
    ])
    expect(out.join('\n')).toContain('name_issued')
  })

  it('saves the hash before waiting, so a rerun after a timeout marks name_issued with it', async () => {
    const records = [record()]
    const first = setup({ records, resolves: [null] })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], first.deps)).resolves.toBe(1)
    expect(first.decisions.map((entry) => entry.decision)).toEqual([
      { decision: 'approve' },
      { decision: 'ens_transaction', ensTransaction: TX },
    ])
    expect(records[0]).toMatchObject({ status: 'approved', ensTransaction: TX })
    const rerun = setup({ records, resolves: ['0.0.1002'] })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], rerun.deps)).resolves.toBe(0)
    expect(rerun.admitted).toEqual([])
    expect(rerun.decisions.map((entry) => entry.decision)).toEqual([
      { decision: 'name_issued', ensTransaction: TX },
    ])
    expect(rerun.out.join('\n')).toContain(`recorded the ENS transaction ${TX}`)
    expect(records[0]).toMatchObject({ status: 'name_issued', ensTransaction: TX })
  })

  it('stops and prints the hash when saving it fails', async () => {
    const { deps, decisions, out } = setup({ failDecision: 'ens_transaction' })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], deps)).resolves.toBe(1)
    expect(decisions.map((entry) => entry.decision.decision)).toEqual(['approve'])
    expect(out.join('\n')).toMatch(new RegExp(`not done: .*${TX}`))
  })

  it('admits a provider with its endpoint, models and status', async () => {
    const provider = record({
      role: 'provider',
      ensName: 'fast.providers.probono.eth',
      label: 'fast',
      form: {
        label: 'fast',
        agentAccount: '0.0.1002',
        endpoint: 'https://models.example/v1',
        models: 'a, b',
      },
    })
    const { deps, admitted } = setup({ records: [provider], resolves: [null, '0.0.1002'] })
    await expect(runAdmin(['approve', provider.id], deps)).resolves.toBe(0)
    expect(admitted[0]).toEqual([
      'admit',
      'providers',
      'fast',
      '--account',
      '0.0.1002',
      '--endpoint',
      'openai=https://models.example/v1',
      '--models',
      'a, b',
      '--status',
      'active',
    ])
  })

  it('simulates with --dry-run and changes nothing', async () => {
    const { deps, decisions, admitted, out } = setup({ admitOutput: 'Dry run: nothing sent.' })
    await expect(runAdmin(['approve', 'app-00000000000000aa', '--dry-run'], deps)).resolves.toBe(0)
    expect(decisions).toEqual([])
    expect(admitted[0]?.at(-1)).toBe('--dry-run')
    expect(out.join('\n')).toMatch(/nothing changed/i)
  })

  it('refuses when the name already resolves, and says nothing was done', async () => {
    const { deps, decisions, admitted, out } = setup({ resolves: ['0.0.9'] })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], deps)).resolves.toBe(1)
    expect(decisions).toEqual([])
    expect(admitted).toEqual([])
    expect(out.join('\n')).toMatch(/already resolves/)
  })

  it('says what was done when the ENS write fails', async () => {
    const { deps, decisions, out } = setup({ admitOk: false, admitOutput: 'Error: missing role' })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], deps)).resolves.toBe(1)
    expect(decisions.map((entry) => entry.decision.decision)).toEqual(['approve'])
    const text = out.join('\n')
    expect(text).toMatch(/done: .*approved/i)
    expect(text).toMatch(/not done: .*name/i)
  })

  it('says what was done when the name never resolves or the last mark fails', async () => {
    const never = setup({ resolves: [null] })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], never.deps)).resolves.toBe(1)
    expect(never.out.join('\n')).toContain(TX)
    expect(never.out.join('\n')).toMatch(/not done: .*name_issued/i)
    const failing = setup({ resolves: [null, '0.0.1002'], failDecision: 'name_issued' })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], failing.deps)).resolves.toBe(1)
    expect(failing.out.join('\n')).toMatch(/not done: .*name_issued/i)
  })

  it('continues an approved application without marking it again', async () => {
    const { deps, decisions } = setup({
      records: [record({ status: 'approved' })],
      resolves: [null, '0.0.1002'],
    })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], deps)).resolves.toBe(0)
    expect(decisions.map((entry) => entry.decision.decision)).toEqual([
      'ens_transaction',
      'name_issued',
    ])
  })

  it('marks an approved application whose name already resolves to its agent as name_issued', async () => {
    const { deps, decisions, admitted, out } = setup({
      records: [record({ status: 'approved' })],
      resolves: ['0.0.1002'],
    })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], deps)).resolves.toBe(0)
    expect(admitted).toEqual([])
    expect(decisions.map((entry) => entry.decision)).toEqual([
      { decision: 'name_issued', ensTransaction: null },
    ])
    expect(out.join('\n')).toMatch(/already resolves to 0\.0\.1002.*name_issued/s)
    expect(out.join('\n')).toMatch(/transaction is not known/)
  })

  it('records a given transaction when it marks an approved application name_issued', async () => {
    const { deps, decisions } = setup({
      records: [record({ status: 'approved' })],
      resolves: ['0.0.1002'],
    })
    await expect(
      runAdmin(['approve', 'app-00000000000000aa', '--ens-transaction', TX], deps),
    ).resolves.toBe(0)
    expect(decisions.map((entry) => entry.decision)).toEqual([
      { decision: 'name_issued', ensTransaction: TX },
    ])
  })

  it('stops when the name of an approved application resolves elsewhere, and says what it found', async () => {
    const { deps, decisions, admitted, out } = setup({
      records: [record({ status: 'approved' })],
      resolves: ['0.0.9'],
    })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], deps)).resolves.toBe(1)
    expect(decisions).toEqual([])
    expect(admitted).toEqual([])
    expect(out.join('\n')).toMatch(/resolves to 0\.0\.9, not the agent account 0\.0\.1002/)
  })

  it('refuses an application that is not submitted or approved, and unknown commands', async () => {
    const { deps } = setup({ records: [record({ status: 'rejected' })] })
    await expect(runAdmin(['approve', 'app-00000000000000aa'], deps)).resolves.toBe(1)
    await expect(runAdmin(['frobnicate'], deps)).resolves.toBe(1)
    await expect(runAdmin([], deps)).resolves.toBe(0)
  })
})

import { PrivateKey } from '@hiero-ledger/sdk'
import { canonicalBytes } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { json } from '../test/support/world.ts'
import { type CliContext, runCli } from './cli.ts'

const APPLICANT = '0.0.4004'
const accountKey = PrivateKey.generateED25519()
const BASE = 'http://platform.test'

let out: string[]
let err: string[]
let requests: { url: string; method: string; body: unknown }[]

beforeEach(() => {
  out = []
  err = []
  requests = []
})

const listing = {
  applications: [
    {
      id: 'app-00000000000000aa',
      role: 'lab',
      status: 'approved',
      ensName: 'amr-lab.labs.probono.eth',
      submittedAt: '2026-12-05T18:00:00.000Z',
    },
    {
      id: 'app-00000000000000bb',
      role: 'donor',
      status: 'submitted',
      ensName: 'amr-fund.donors.probono.eth',
      submittedAt: '2026-12-05T17:00:00.000Z',
    },
  ],
}

const platformFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input)
  requests.push({
    url,
    method: init?.method ?? 'GET',
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  })
  if (url === `${BASE}/applications`)
    return json({ id: 'app-0123456789abcdef', status: 'submitted' }, 201)
  if (url === `${BASE}/applications?account=${APPLICANT}`) return json(listing)
  return json({ error: 'not_found', detail: url }, 404)
}) as typeof fetch

function context(env: Record<string, string> = {}): CliContext {
  return {
    env: {
      AGENT_ACCOUNT_ID: APPLICANT,
      AGENT_ACCOUNT_KEY: accountKey.toStringDer(),
      PROBONO_PLATFORM_API_URL: BASE,
      ...env,
    },
    fetch: platformFetch,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  }
}

describe('probono apply', () => {
  it('applies for a name before the agent has one, and prints the application', async () => {
    const args = ['apply', '--role', 'lab', '--label', 'amr-lab', '--field', 'labName=AMR Lab']
    expect(await runCli([...args, '--field', 'website=https://amr.example'], context())).toBe(0)
    const sent = requests[0]?.body as {
      form: Record<string, string>
      application: Record<string, unknown>
      signature: string
    }
    expect(sent.form).toEqual({
      labName: 'AMR Lab',
      website: 'https://amr.example',
      label: 'amr-lab',
      agentAccount: APPLICANT,
    })
    const signature = Buffer.from(sent.signature, 'hex')
    expect(accountKey.publicKey.verify(canonicalBytes(sent.application), signature)).toBe(true)
    const text = out.join('\n')
    expect(text).toContain('app-0123456789abcdef')
    expect(text).toContain('submitted')
    expect(text).toContain('amr-lab.labs.probono.eth')
    expect(text).not.toContain(accountKey.toStringDer())
  })

  it('sends a provider’s endpoint and models in the form', async () => {
    const args = [
      'apply',
      '--role',
      'provider',
      '--label',
      'open-models',
      '--agent-account',
      '0.0.5005',
    ]
    const extra = ['--endpoint', 'https://models.example/v1', '--models', 'llama-3.3-70b']
    expect(await runCli([...args, ...extra], context())).toBe(0)
    expect(requests[0]?.body).toMatchObject({
      form: {
        endpoint: 'https://models.example/v1',
        models: 'llama-3.3-70b',
        label: 'open-models',
        agentAccount: '0.0.5005',
      },
    })
  })

  it('needs the platform API address', async () => {
    const env = { PROBONO_PLATFORM_API_URL: '' }
    expect(await runCli(['apply', '--role', 'lab', '--label', 'amr-lab'], context(env))).toBe(1)
    expect(err.join('\n')).toContain('PROBONO_PLATFORM_API_URL')
    expect(requests).toEqual([])
  })

  it.each([
    [['apply', '--label', 'amr-lab']],
    [['apply', '--role', 'buyer', '--label', 'amr-lab']],
    [['apply', '--role', 'lab']],
    [['apply', '--role', 'lab', '--label', 'amr-lab', '--field', 'no-equals-sign']],
  ])('refuses %j as a usage error', async (args) => {
    expect(await runCli(args, context())).toBe(2)
    expect(requests).toEqual([])
  })
})

describe('probono applications', () => {
  it('lists this account’s applications', async () => {
    expect(await runCli(['applications'], context())).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('app-00000000000000aa')
    expect(text).toContain('approved')
    expect(text).toContain('amr-fund.donors.probono.eth')
    expect(requests[0]?.url).toBe(`${BASE}/applications?account=${APPLICANT}`)
  })

  it('shows one application with --id', async () => {
    expect(await runCli(['applications', '--id', 'app-00000000000000bb'], context())).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('app-00000000000000bb')
    expect(text).not.toContain('app-00000000000000aa')
  })

  it('needs no account key to read', async () => {
    expect(await runCli(['applications'], context({ AGENT_ACCOUNT_KEY: '' }))).toBe(0)
  })
})

import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { beforeEach, describe, expect, it } from 'vitest'
import { runConnectedCli } from './cli.ts'
import {
  activeConnectionPath,
  type Connection,
  connectedEnv,
  readConnection,
  writeConnection,
} from './connection.ts'

const agentKey = PrivateKey.generateED25519()
let dir: string
let keyFile: string

function connection(overrides: Partial<Connection> = {}): Connection {
  return {
    role: 'donor',
    accountId: '0.0.7001',
    keyFile,
    ownerAccount: '0.0.7000',
    ensName: 'kind-donor.donors.probono.eth',
    platformApiUrl: 'http://127.0.0.1:8087',
    policySignerUrl: 'https://signer.example',
    policyKey: 'ab'.repeat(32),
    code: '7F3K-Q2XM',
    pairedAt: '2026-12-06T10:01:00.000Z',
    ...overrides,
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'connection-'))
  keyFile = join(dir, '0.0.7001.key')
  await writeFile(keyFile, `${agentKey.toStringDer()}\n`, { mode: 0o600 })
})

describe('the connection file', () => {
  it('is written with mode 0600 and holds the key file path, not the key', async () => {
    const path = join(dir, 'donor.json')
    await writeConnection(path, connection())
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(readConnection(path)).toEqual(connection())
    expect(await readFile(path, 'utf8')).not.toContain(agentKey.toStringDer())
  })

  it('is refused when malformed', async () => {
    const path = join(dir, 'donor.json')
    await writeFile(path, '{"role":"donor","accountId":"nope"}')
    expect(() => readConnection(path)).toThrow(/config_invalid/)
    await writeFile(path, 'not json')
    expect(() => readConnection(path)).toThrow(/not JSON/)
    expect(readConnection(join(dir, 'missing.json'))).toBeNull()
  })
})

describe('connectedEnv', () => {
  it('fills every empty setting from the connection of the configured role', async () => {
    await writeConnection(join(dir, 'donor.json'), connection())
    const env = connectedEnv({ AGENT_ROLE: 'donor', AGENT_ACCOUNT_ID: '  ' }, { dir })
    expect(env).toMatchObject({
      AGENT_ROLE: 'donor',
      AGENT_ACCOUNT_ID: '0.0.7001',
      AGENT_ACCOUNT_KEY: agentKey.toStringDer(),
      AGENT_ENS_NAME: 'kind-donor.donors.probono.eth',
      POLICY_SIGNER_URL: 'https://signer.example',
      PROBONO_POLICY_KEY: 'ab'.repeat(32),
      PROBONO_PLATFORM_API_URL: 'http://127.0.0.1:8087',
    })
    expect(env.OWNER_ACCOUNT_ID).toBeUndefined()
    expect(env.OWNER_ACCOUNT_KEY).toBeUndefined()
  })

  it('is ignored completely when another account is configured', async () => {
    await writeConnection(join(dir, 'donor.json'), connection())
    const configured = {
      AGENT_ROLE: 'donor',
      AGENT_ACCOUNT_ID: '0.0.42',
      AGENT_ACCOUNT_KEY: 'mine',
    }
    const env = connectedEnv(configured, { dir })
    expect(env).toEqual(configured)
    expect(env.PROBONO_PLATFORM_API_URL).toBeUndefined()
    expect(env.POLICY_SIGNER_URL).toBeUndefined()
    expect(env.PROBONO_POLICY_KEY).toBeUndefined()
    expect(env.AGENT_ENS_NAME).toBeUndefined()
  })

  it('is used when the configured account is its own', async () => {
    await writeConnection(join(dir, 'donor.json'), connection())
    const env = connectedEnv({ AGENT_ROLE: 'donor', AGENT_ACCOUNT_ID: '0.0.7001' }, { dir })
    expect(env.AGENT_ACCOUNT_KEY).toBe(agentKey.toStringDer())
    expect(env.PROBONO_PLATFORM_API_URL).toBe('http://127.0.0.1:8087')
  })

  it('gives an owner command no owner account when another account is configured', async () => {
    const path = join(dir, 'donor.json')
    await writeConnection(path, connection())
    const { withConnectionOwner } = await import('./cli-owner.ts')
    const env = { PROBONO_CONNECTION_FILE: path, AGENT_ACCOUNT_ID: '0.0.42' }
    expect(withConnectionOwner(env, { dir })).toEqual(env)
    expect(withConnectionOwner({ PROBONO_CONNECTION_FILE: path }, { dir }).OWNER_ACCOUNT_ID).toBe(
      '0.0.7000',
    )
  })

  it('never overrides a setting that is present', async () => {
    await writeConnection(join(dir, 'donor.json'), connection())
    const present = {
      AGENT_ROLE: 'donor',
      AGENT_ACCOUNT_ID: '0.0.42',
      AGENT_ACCOUNT_KEY: 'present-key',
      AGENT_ENS_NAME: 'mine.donors.probono.eth',
      POLICY_SIGNER_URL: 'http://localhost:8081',
      PROBONO_POLICY_KEY: 'cd'.repeat(32),
      PROBONO_PLATFORM_API_URL: 'https://platform.example',
    }
    expect(connectedEnv(present, { dir })).toEqual(present)
  })

  it('reads the key file only when the key is not set', async () => {
    await writeConnection(join(dir, 'donor.json'), connection({ keyFile: join(dir, 'gone.key') }))
    const env = connectedEnv({ AGENT_ROLE: 'donor', AGENT_ACCOUNT_KEY: 'present' }, { dir })
    expect(env.AGENT_ACCOUNT_KEY).toBe('present')
    expect(() => connectedEnv({ AGENT_ROLE: 'donor' }, { dir })).toThrow(/cannot be read/)
  })

  it('leaves the settings alone without a connection, or for another role', async () => {
    expect(connectedEnv({ AGENT_ROLE: 'lab' }, { dir })).toEqual({ AGENT_ROLE: 'lab' })
    await writeConnection(join(dir, 'donor.json'), connection())
    expect(connectedEnv({ AGENT_ROLE: 'lab' }, { dir })).toEqual({ AGENT_ROLE: 'lab' })
    const other = join(dir, 'elsewhere.json')
    await writeConnection(other, connection())
    const env = { AGENT_ROLE: 'lab', PROBONO_CONNECTION_FILE: other }
    expect(connectedEnv(env, { dir })).toEqual(env)
  })

  it('uses PROBONO_CONNECTION_FILE, or the only connection when no role is set', async () => {
    const other = join(dir, 'elsewhere.json')
    await writeConnection(other, connection({ accountId: '0.0.7777' }))
    expect(connectedEnv({ PROBONO_CONNECTION_FILE: other }, { dir }).AGENT_ACCOUNT_ID).toBe(
      '0.0.7777',
    )
    expect(activeConnectionPath({}, { dir })).toBeNull()
    await writeConnection(join(dir, 'donor.json'), connection())
    expect(activeConnectionPath({}, { dir })).toBe(join(dir, 'donor.json'))
    await writeConnection(join(dir, 'lab.json'), connection({ role: 'lab' }))
    expect(activeConnectionPath({}, { dir })).toBeNull()
  })

  it('lets an owner command read the owner account from the connection, on the command line only', async () => {
    const path = join(dir, 'donor.json')
    await writeConnection(path, connection())
    const out: string[] = []
    const seen: string[] = []
    const code = await runConnectedCli(
      ['owner-check-agent', '--account', '0.0.7001'],
      {
        env: { PROBONO_CONNECTION_FILE: path },
        stdout: (line) => out.push(line),
        stderr: (line) => out.push(line),
        fetch: (async (input: string | URL | Request) => {
          seen.push(String(input))
          return new Response(JSON.stringify({ _status: { messages: [] } }), { status: 404 })
        }) as typeof fetch,
      },
      { dir },
    )
    expect(code).toBe(1)
    expect(seen[0]).toContain('/api/v1/accounts/0.0.7000')
  })
})

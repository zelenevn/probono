import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { proto } from '@hiero-ledger/proto'
import { PrivateKey, type Transaction } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { runCli } from './cli.ts'
import { ownerCommands } from './cli-owner.ts'
import * as entry from './index.ts'
import * as ownerModule from './owner.ts'

const here = dirname(fileURLToPath(import.meta.url))
const agentsDir = join(here, '..', '..')
const ownerKey = PrivateKey.generateED25519()
const OWNER = '0.0.5005'
const AGENT = '0.0.7007'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function run(args: string[], env: Record<string, string>, extra = {}) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, {
    env,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    ...extra,
  })
  return { code, out, err, text: [...out, ...err].join('\n') }
}

const ownerEnv = {
  HEDERA_NETWORK: 'testnet',
  OWNER_ACCOUNT_ID: OWNER,
  OWNER_ACCOUNT_KEY: ownerKey.toStringDer(),
}

describe('probono owner commands', () => {
  it('creates an agent account and prints the account, the key file and the settings, never a key', async () => {
    const keysDir = await mkdtemp(join(tmpdir(), 'cli-owner-'))
    const sent: Transaction[] = []
    const result = await run(
      ['owner-create-agent', '--hbar', '3', '--usdc', '--key-dir', keysDir],
      ownerEnv,
      {
        owner: {
          submit: async (transaction: Transaction) => {
            sent.push(transaction)
            return { status: 'SUCCESS', accountId: AGENT }
          },
        },
      },
    )
    expect(result.code).toBe(0)
    expect(sent).toHaveLength(2)
    const keyFileLine = result.out.find((line) => line.startsWith('key file'))
    const keyFile = keyFileLine?.slice('key file'.length).trim().split(' ')[0] ?? ''
    const agentDer = (await readFile(keyFile, 'utf8')).trim()
    expect(result.out[0]).toBe(`account     ${AGENT}`)
    expect(result.text).toContain('AGENT_ACCOUNT_ID=0.0.7007')
    expect(result.text).toContain(`AGENT_ACCOUNT_KEY=<the contents of ${keyFile}>`)
    expect(result.text).not.toContain(agentDer)
    expect(result.text).not.toContain(ownerKey.toStringDer())
    expect(result.text).not.toContain(ownerKey.toStringRaw())
    expect(result.text).not.toContain(PrivateKey.fromStringDer(agentDer).toStringRaw())
  })

  it('refuses without the owner key and does not echo the setting', async () => {
    const result = await run(['owner-revoke', '--account', AGENT], {
      HEDERA_NETWORK: 'testnet',
      OWNER_ACCOUNT_ID: OWNER,
    })
    expect(result.code).toBe(1)
    expect(result.text).toContain('OWNER_ACCOUNT_KEY is not set')
  })

  it('names an invalid owner key without printing it', async () => {
    const bad = `30${'ab'.repeat(40)}`
    const result = await run(['owner-withdraw', '--account', AGENT], {
      ...ownerEnv,
      OWNER_ACCOUNT_KEY: bad,
    })
    expect(result.code).toBe(1)
    expect(result.text).toContain('OWNER_ACCOUNT_KEY is not a valid private key')
    expect(result.text).not.toContain(bad)
  })

  it('prints every step with its transaction when a withdrawal stops half way', async () => {
    let calls = 0
    const result = await run(['owner-withdraw', '--account', AGENT], ownerEnv, {
      fetch: async () => json({ tokens: [{ token_id: '0.0.429274', balance: 5000 }] }),
      owner: {
        readHbar: async () => 100n,
        submit: async () => {
          calls += 1
          return { status: calls === 1 ? 'SUCCESS' : 'INSUFFICIENT_PAYER_BALANCE' }
        },
      },
    })
    expect(result.code).toBe(1)
    expect(result.err.filter((line) => line.startsWith('step'))).toEqual([
      'step        withdraw USDC: done (5000 units)',
      'step        withdraw HBAR: failed (INSUFFICIENT_PAYER_BALANCE)',
    ])
    expect(result.err.filter((line) => line.startsWith('transaction'))).toHaveLength(2)
    expect(result.text).toContain('the USDC moved')
  })

  it("checks an agent account's key against the owner's key on the Mirror Node", async () => {
    const other = PrivateKey.generateED25519().publicKey.toStringRaw()
    const ownerHex = ownerKey.publicKey.toStringRaw()
    const encoded = proto.Key.encode({
      thresholdKey: {
        threshold: 1,
        keys: {
          keys: [{ ed25519: Buffer.from(other, 'hex') }, { ed25519: Buffer.from(ownerHex, 'hex') }],
        },
      },
    }).finish()
    const keys: Record<string, unknown> = {
      [OWNER]: { _type: 'ED25519', key: ownerHex },
      [AGENT]: { _type: 'ProtobufEncoded', key: Buffer.from(encoded).toString('hex') },
    }
    const fetch = async (url: string | URL | Request) => {
      const id = String(url).split('/').pop() ?? ''
      return json({ account: id, key: keys[id] })
    }
    const ok = await run(
      ['owner-check-agent', '--account', AGENT],
      { OWNER_ACCOUNT_ID: OWNER },
      { fetch },
    )
    expect(ok.code).toBe(0)
    expect(ok.out[1]).toBe(`key         1 of 2: owner ${ownerHex}, other ${other} (ED25519)`)
    keys[AGENT] = { _type: 'ED25519', key: ownerHex }
    const revoked = await run(
      ['owner-check-agent', '--account', AGENT],
      { OWNER_ACCOUNT_ID: OWNER },
      { fetch },
    )
    expect(revoked.code).toBe(1)
    expect(revoked.text).toContain("the owner's key alone")
  })

  it.each([
    [['owner-create-agent'], '--hbar is required'],
    [['owner-withdraw'], '--account is required'],
    [['owner-revoke', '--account', AGENT, '--hbar', '1'], 'takes only --account'],
    [['owner-create-agent', '--hbar', 'lots'], 'not an HBAR amount'],
  ])('refuses %j as a usage error', async (args, message) => {
    const result = await run(args, ownerEnv)
    expect(result.code).toBe(2)
    expect(result.text).toContain(message)
  })
})

function snake(command: string): string {
  return command.replaceAll('-', '_')
}

async function sourceFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir)
  return names
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => join(dir, name))
}

describe('owner commands stay out of the agent tools', () => {
  const ownerNames = [...ownerCommands].flatMap((command) => [command, snake(command)])

  it('no role of the agent tools server offers an owner command as a tool', async () => {
    const files = (await sourceFiles(join(agentsDir, 'grant-tools', 'src'))).filter((file) =>
      /-tools\.ts$/.test(file),
    )
    const toolNames: string[] = []
    for (const file of files) {
      const text = await readFile(file, 'utf8')
      for (const match of text.matchAll(/^\s*name: '([a-z_]+)',$/gm)) toolNames.push(match[1] ?? '')
    }
    expect(toolNames).toEqual(expect.arrayContaining(['fund_grant', 'paid_call', 'ask']))
    for (const name of toolNames) {
      expect(ownerNames).not.toContain(name)
      expect(name).not.toMatch(/owner|withdraw|revoke|create_agent/)
    }
  })

  it('the agent tools server and the plugin bundles never read the owner settings', async () => {
    const files = [
      ...(await sourceFiles(join(agentsDir, 'grant-tools', 'src'))),
      ...(await readdir(join(agentsDir, 'plugins', 'claude-code', 'dist')))
        .filter((name) => name.endsWith('.mjs'))
        .map((name) => join(agentsDir, 'plugins', 'claude-code', 'dist', name)),
    ]
    expect(files.length).toBeGreaterThan(5)
    for (const file of files) {
      const text = await readFile(file, 'utf8')
      expect(text, file).not.toMatch(/OWNER_ACCOUNT_(ID|KEY)|cli-owner|\/owner\.ts/)
      for (const name of ownerCommands) expect(text, file).not.toContain(name)
    }
  })

  it('the package entry the server imports exports no owner function', () => {
    const exported = Object.keys(entry)
    for (const name of Object.keys(ownerModule)) expect(exported).not.toContain(name)
  })
})

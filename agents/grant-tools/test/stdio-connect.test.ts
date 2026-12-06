import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PrivateKey } from '@hiero-ledger/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const ACCOUNT = '0.0.8001'
const NAME = 'amr-lab.labs.probono.eth'

type Opened = { labName: string; labAccountId: string }

let server: Server | undefined
let client: Client | undefined

afterEach(async () => {
  await client?.close()
  client = undefined
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()))
  server = undefined
})

function fakeSigner(opened: Opened[]): Promise<string> {
  const listening = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      if (request.method === 'POST' && request.url === '/grants') {
        opened.push(JSON.parse(body) as Opened)
        response.writeHead(403, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'lab_delisted', detail: 'a test signer' }))
        return
      }
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'pairing_unknown', detail: 'no pairing' }))
    })
  })
  server = listening
  return new Promise((done) =>
    listening.listen(0, '127.0.0.1', () =>
      done(`http://127.0.0.1:${(listening.address() as AddressInfo).port}`),
    ),
  )
}

async function call(name: string) {
  const result = await client?.callTool({ name, arguments: {} })
  return result?.structuredContent as Record<string, unknown>
}

describe('the tools server over stdio', () => {
  it('connects without a restart once the connection file appears, then takes the name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'probono-stdio-'))
    const opened: Opened[] = []
    const base = await fakeSigner(opened)
    const connectionFile = join(dir, 'lab.json')
    const keyFile = join(dir, `${ACCOUNT}.key`)
    const connection = {
      role: 'lab',
      accountId: ACCOUNT,
      keyFile,
      ownerAccount: '0.0.8000',
      ensName: null as string | null,
      platformApiUrl: base,
      policySignerUrl: base,
      policyKey: 'ab'.repeat(32),
      code: '7F3K-Q2XM',
      pairedAt: '2026-12-06T10:00:00.000Z',
    }
    client = new Client({ name: 'stdio-test', version: '0' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(here, '..', 'src', 'main.ts')],
        cwd: join(here, '..'),
        stderr: 'ignore',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: dir,
          AGENT_ROLE: 'lab',
          AGENT_DATA_DIR: join(dir, 'data'),
          PROBONO_CONNECTION_FILE: connectionFile,
          HEDERA_NETWORK: 'testnet',
        },
      }),
    )

    expect(await call('open_grant')).toMatchObject({ ok: false, reason: 'not_connected' })

    writeFileSync(keyFile, `${PrivateKey.generateED25519().toStringDer()}\n`, { mode: 0o600 })
    writeFileSync(connectionFile, JSON.stringify(connection), { mode: 0o600 })
    const unnamed = await call('open_grant')
    expect(unnamed).toMatchObject({ ok: false, reason: 'config_invalid' })
    expect(String(unnamed.detail)).toMatch(/AGENT_ENS_NAME/)
    expect(opened).toHaveLength(0)

    writeFileSync(connectionFile, JSON.stringify({ ...connection, ensName: NAME }))
    expect(await call('open_grant')).toMatchObject({ ok: false, reason: 'lab_delisted' })
    expect(opened).toEqual([expect.objectContaining({ labName: NAME, labAccountId: ACCOUNT })])

    writeFileSync(
      connectionFile,
      JSON.stringify({ ...connection, ensName: 'other.labs.probono.eth' }),
    )
    await call('open_grant')
    expect(opened[1]).toMatchObject({ labName: NAME, labAccountId: ACCOUNT })

    const status = await call('connection_status')
    expect(status.ok).toBe(true)
    expect(status.data).not.toHaveProperty('restartNeeded')
  }, 60_000)
})

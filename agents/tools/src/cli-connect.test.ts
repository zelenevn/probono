import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from '@hiero-ledger/proto'
import { PrivateKey, PublicKey } from '@hiero-ledger/sdk'
import { beforeEach, describe, expect, it } from 'vitest'
import { runCli } from './cli.ts'
import type { ConnectContext } from './cli-connect.ts'
import type { PairingLogLine } from './connection.ts'
import {
  type ApplicationState,
  fingerprintOf,
  keyHoldsAlone,
  type PairingClient,
  type PairingView,
} from './pairing.ts'

const ownerKey = PrivateKey.generateECDSA()
const OWNER = '0.0.8000'
const AGENT = '0.0.8001'
const APP = 'app-00112233445566aa'
const START = Date.parse('2026-12-06T10:00:00.000Z')
const FIFTEEN_MINUTES = 15 * 60 * 1000

function listKey(keys: PublicKey[], threshold = 1) {
  const members = keys.map((key) =>
    key.type === 'ED25519' ? { ed25519: key.toBytesRaw() } : { ECDSASecp256k1: key.toBytesRaw() },
  )
  const encoded = proto.Key.encode({
    thresholdKey: { threshold, keys: { keys: members } },
  }).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(encoded).toString('hex') }
}

const agentPublic = (hex: string) => PublicKey.fromStringED25519(hex)

type World = {
  pairing: PairingView | null
  application: ApplicationState | null
  mirrorKey: (agentHex: string) => unknown
  onPoll: (poll: number) => void
  polls: number
  now: number
  logs: PairingLogLine[]
}

let dir: string
let keysDir: string
let world: World

function change(fields: Partial<PairingView>): void {
  if (world.pairing) world.pairing = { ...world.pairing, ...fields }
}

const setAccount = () =>
  change({ status: 'account_created', accountId: AGENT, ownerAccount: OWNER })

const fakeClient: PairingClient = {
  async create(role, agentPublicKey) {
    world.pairing = {
      code: '7F3K-Q2XM',
      role,
      agentPublicKey,
      fingerprint: fingerprintOf(agentPublicKey),
      status: 'waiting',
      accountId: null,
      ownerAccount: null,
      applicationId: null,
      ensName: null,
      createdAt: new Date(world.now).toISOString(),
      expiresAt: new Date(world.now + FIFTEEN_MINUTES).toISOString(),
    }
    return { ...world.pairing, url: 'https://probono-lab.app/connect/7F3K-Q2XM' }
  },
  async read() {
    world.polls += 1
    world.onPoll(world.polls)
    if (!world.pairing) throw new Error('no pairing')
    return world.pairing
  },
  async application() {
    if (!world.application) throw new Error('no application')
    return world.application
  },
  async signer() {
    return { url: 'https://signer.example', policyKey: 'ab'.repeat(32) }
  },
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'connect-'))
  keysDir = join(dir, 'keys')
  world = {
    pairing: null,
    application: null,
    mirrorKey: (agentHex) => listKey([agentPublic(agentHex), ownerKey.publicKey]),
    onPoll: () => undefined,
    polls: 0,
    now: START,
    logs: [],
  }
})

async function connect(args: string[], env: Record<string, string> = {}) {
  const out: string[] = []
  const err: string[] = []
  const context: ConnectContext = {
    env: { HEDERA_NETWORK: 'testnet', ...env },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    pairing: {
      client: () => fakeClient,
      readKey: async () => world.mirrorKey(world.pairing?.agentPublicKey ?? ''),
      place: { dir },
      now: () => world.now,
      sleep: async (ms) => {
        world.now += ms
      },
      log: async (line) => {
        world.logs.push(line)
      },
    },
  }
  const code = await runCli(['connect', ...args], context)
  return { code, out, err, text: [...out, ...err].join('\n') }
}

describe('probono connect', () => {
  it('pairs a donor: link, code and fingerprint, then the account, then the name', async () => {
    world.onPoll = (poll) => {
      if (poll === 2) setAccount()
      if (poll === 4) {
        change({ status: 'applied', applicationId: APP })
        world.application = {
          status: 'submitted',
          ensName: 'kind.donors.probono.eth',
          rejectionReason: null,
        }
      }
      if (poll === 6) change({ status: 'name_issued', ensName: 'kind.donors.probono.eth' })
    }
    const result = await connect(['--role', 'donor', '--key-dir', keysDir])
    expect(result.err).toEqual([])
    expect(result.code).toBe(0)
    const agentHex = world.pairing?.agentPublicKey ?? ''
    expect(result.out).toContain('link        https://probono-lab.app/connect/7F3K-Q2XM')
    expect(result.out).toContain('code        7F3K-Q2XM')
    expect(result.out).toContain(`fingerprint ${fingerprintOf(agentHex)}`)
    expect(result.text).toMatch(/warning +continue in the browser only if you started this command/)
    expect(result.out).toContain(`account     ${AGENT} (owner ${OWNER})`)
    expect(result.out).toContain('name        kind.donors.probono.eth')
    const saved = JSON.parse(await readFile(join(dir, 'donor.json'), 'utf8'))
    expect(saved).toEqual({
      role: 'donor',
      accountId: AGENT,
      keyFile: join(keysDir, `${AGENT}.key`),
      ownerAccount: OWNER,
      ensName: 'kind.donors.probono.eth',
      platformApiUrl: 'https://probono-platform-api.zlnck.dev',
      policySignerUrl: 'https://signer.example',
      policyKey: 'ab'.repeat(32),
      code: '7F3K-Q2XM',
      pairedAt: '2026-12-06T10:00:03.000Z',
    })
    expect((await stat(join(dir, 'donor.json'))).mode & 0o777).toBe(0o600)
    expect((await stat(saved.keyFile)).mode & 0o777).toBe(0o600)
    expect(await readdir(keysDir)).toEqual([`${AGENT}.key`])
    const key = PrivateKey.fromStringDer((await readFile(saved.keyFile, 'utf8')).trim())
    expect(key.publicKey.toStringRaw()).toBe(agentHex)
    expect(await readdir(dir)).not.toContain('donor.pending.json')
    expect(world.logs.map((line) => line.step)).toEqual([
      'pairing_started',
      'account_saved',
      'name_saved',
    ])
    expect(result.text).not.toContain(key.toStringDer())
    expect(result.text).not.toContain(key.toStringRaw())
  })

  it('refuses to save anything when the account’s key lacks its own public key', async () => {
    world.onPoll = (poll) => {
      if (poll === 1) setAccount()
    }
    world.mirrorKey = () => listKey([PrivateKey.generateED25519().publicKey, ownerKey.publicKey])
    const result = await connect(['--role', 'donor', '--key-dir', keysDir])
    expect(result.code).toBe(1)
    expect(result.text).toMatch(/error pairing_key_mismatch: .*nothing was saved/)
    expect(await readdir(dir)).not.toContain('donor.json')
    const [keyName] = await readdir(keysDir)
    expect(keyName).toMatch(/^agent-[0-9a-f]{16}\.key$/)
    expect(world.logs.at(-1)).toMatchObject({ step: 'account_refused', ok: false })
  })

  it('refuses a key list that needs both keys', async () => {
    world.onPoll = (poll) => {
      if (poll === 1) setAccount()
    }
    world.mirrorKey = (agentHex) => listKey([agentPublic(agentHex), ownerKey.publicKey], 2)
    const result = await connect(['--role', 'donor', '--key-dir', keysDir])
    expect(result.text).toMatch(/pairing_key_mismatch/)
    expect(await readdir(dir)).not.toContain('donor.json')
  })

  it('stops after the account for a buyer, which needs no name', async () => {
    world.onPoll = (poll) => {
      if (poll === 1) setAccount()
    }
    const result = await connect(['--role', 'buyer', '--key-dir', keysDir])
    expect(result.code).toBe(0)
    expect(world.polls).toBe(2)
    expect(JSON.parse(await readFile(join(dir, 'buyer.json'), 'utf8')).ensName).toBeNull()
  })

  it('keeps polling through a passing platform failure', async () => {
    let failed = false
    const flaky: PairingClient = {
      ...fakeClient,
      async read(code) {
        if (!failed) {
          failed = true
          const { ToolsError } = await import('./errors.ts')
          throw new ToolsError('platform_unreachable', 'GET /pairings: request timed out')
        }
        return fakeClient.read(code)
      },
    }
    world.onPoll = () => setAccount()
    const out: string[] = []
    const err: string[] = []
    const code = await runCli(['connect', '--role', 'buyer', '--key-dir', keysDir], {
      env: { HEDERA_NETWORK: 'testnet' },
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      pairing: {
        client: () => flaky,
        readKey: async () => world.mirrorKey(world.pairing?.agentPublicKey ?? ''),
        place: { dir },
        sleep: async () => undefined,
        log: async () => undefined,
      },
    })
    expect(code).toBe(0)
    expect(err[0]).toMatch(/^warning .*timed out; trying again$/)
  })

  it('stops when the code expires with no account', async () => {
    world.onPoll = () => {
      if (world.now >= START + FIFTEEN_MINUTES) change({ status: 'expired' })
    }
    const result = await connect(['--role', 'lab', '--key-dir', keysDir])
    expect(result.code).toBe(1)
    expect(result.text).toMatch(/error pairing_expired/)
    expect(world.polls).toBe(301)
  })

  it('stops on a rejection, with the reason', async () => {
    world.onPoll = (poll) => {
      if (poll !== 1) return
      setAccount()
      change({ status: 'applied', applicationId: APP })
      world.application = {
        status: 'rejected',
        ensName: 'x.labs.probono.eth',
        rejectionReason: 'not a research lab',
      }
    }
    const result = await connect(['--role', 'lab', '--key-dir', keysDir])
    expect(result.code).toBe(1)
    expect(result.text).toMatch(/error name_rejected: .*not a research lab/)
  })

  it('refuses when the role is already connected, and keeps the old file with --new', async () => {
    await writeFile(join(dir, 'donor.json'), '{"old":true}\n')
    const refused = await connect(['--role', 'donor', '--key-dir', keysDir])
    expect(refused.code).toBe(1)
    expect(refused.text).toMatch(/error already_connected: .*--new/)
    expect(world.pairing).toBeNull()
    expect(await readdir(dir)).toEqual(['donor.json'])
    world.onPoll = () => setAccount()
    const again = await connect(['--role', 'buyer', '--new', '--key-dir', keysDir], {
      PROBONO_CONNECTION_FILE: join(dir, 'donor.json'),
    })
    expect(again.code).toBe(0)
    expect(again.out[0]).toMatch(
      /^kept {8}the old connection as .*donor\.2026-12-06T10-00-00-000Z\.json$/,
    )
    const kept = join(dir, 'donor.2026-12-06T10-00-00-000Z.json')
    expect(await readFile(kept, 'utf8')).toBe('{"old":true}\n')
    expect(JSON.parse(await readFile(join(dir, 'donor.json'), 'utf8')).accountId).toBe(AGENT)
  })
})

describe('probono connect --status', () => {
  it('says when nothing is connected', async () => {
    const result = await connect(['--status', '--role', 'lab'])
    expect(result.code).toBe(0)
    expect(result.out[0]).toMatch(/^state {7}not connected/)
  })

  it('finishes a pairing left waiting, then picks up the name, any number of times', async () => {
    world.onPoll = () => {
      if (world.polls === 1) change({ status: 'expired' })
    }
    await connect(['--role', 'donor', '--key-dir', keysDir])
    change({ status: 'waiting' })
    world.onPoll = () => undefined
    const waiting = await connect(['--status', '--role', 'donor'])
    expect(waiting.out[0]).toBe('state       waiting for the wallet')
    expect(waiting.out).toContain('code        7F3K-Q2XM')
    setAccount()
    const connected = await connect(['--status'], { AGENT_ROLE: 'donor' })
    expect(connected.out).toContain('state       connected')
    expect(connected.out).toContain(`account     ${AGENT} (owner ${OWNER})`)
    expect(connected.out).toContain(
      'name        not applied for yet: apply on the page the link opened',
    )
    change({ status: 'name_issued', applicationId: APP, ensName: 'kind.donors.probono.eth' })
    for (let round = 0; round < 3; round += 1) {
      const named = await connect(['--status', '--role', 'donor'])
      expect(named.code).toBe(0)
      expect(named.out).toContain('name        kind.donors.probono.eth')
    }
    expect(world.logs.filter((line) => line.step === 'name_saved')).toHaveLength(1)
    const saved = JSON.parse(await readFile(join(dir, 'donor.json'), 'utf8'))
    expect(saved.ensName).toBe('kind.donors.probono.eth')
  })

  it('refuses usage errors', async () => {
    expect((await connect([])).code).toBe(2)
    expect((await connect(['--status', '--new'])).code).toBe(2)
    expect((await connect(['--role', 'owner'])).code).toBe(2)
  })
})

describe('keyHoldsAlone', () => {
  it('accepts the key alone, a 1-of-n list holding it, or a list of only it', () => {
    const agent = PrivateKey.generateED25519().publicKey
    const hex = agent.toStringRaw()
    expect(keyHoldsAlone({ _type: 'ED25519', key: hex }, hex)).toBe(true)
    expect(keyHoldsAlone(listKey([agent, ownerKey.publicKey]), hex)).toBe(true)
    expect(keyHoldsAlone(listKey([agent, ownerKey.publicKey], 2), hex)).toBe(false)
    expect(keyHoldsAlone(listKey([ownerKey.publicKey]), hex)).toBe(false)
    expect(keyHoldsAlone({ _type: 'ProtobufEncoded', key: 'zz' }, hex)).toBe(false)
    expect(keyHoldsAlone(null, hex)).toBe(false)
  })
})

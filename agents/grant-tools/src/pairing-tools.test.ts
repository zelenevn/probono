import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PairingState } from '@probono/tools'
import { describe, expect, it } from 'vitest'
import { PAIRING_CODE, SECRET, successes } from '../test/fakes.ts'
import type { Backend } from './backend.ts'
import type { Role } from './config.ts'
import { startRuntime } from './runtime.ts'
import { instructionsFor, toolsByRole } from './server.ts'
import { callTool } from './tools.ts'

const roles: Role[] = ['lab', 'donor', 'buyer']

type Connected = Extract<PairingState, { state: 'connected' }>

function place() {
  return { dir: mkdtempSync(join(tmpdir(), 'probono-connections-')) }
}

function env(role: Role, extra: Record<string, string> = {}) {
  return {
    AGENT_ROLE: role,
    AGENT_DATA_DIR: mkdtempSync(join(tmpdir(), 'probono-data-')),
    ...extra,
  }
}

function connected(overrides: Partial<Connected> = {}): Connected {
  return {
    state: 'connected',
    path: '/connections/lab.json',
    connection: {
      role: 'lab',
      accountId: '0.0.8001',
      keyFile: '/keys/0.0.8001.key',
      ownerAccount: '0.0.8000',
      ensName: null,
      platformApiUrl: 'https://platform.example',
      policySignerUrl: null,
      policyKey: null,
      code: PAIRING_CODE,
      pairedAt: '2026-12-04T12:01:00.000Z',
    },
    pairing: null,
    application: null,
    saved: true,
    named: false,
    ...overrides,
  }
}

function runtimeWith(
  role: Role,
  backend: Partial<Backend> = {},
  extra: Record<string, string> = {},
  where = place(),
) {
  return startRuntime(env(role, extra), where, { ...successes(), ...backend })
}

describe('a tools server with no account and no connection file', () => {
  it.each(roles)('starts for a %s and offers the two pairing tools', (role) => {
    const runtime = runtimeWith(role)
    expect(runtime.connected).toBe(false)
    expect(runtime.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['start_pairing', 'connection_status']),
    )
  })

  it.each(roles)('refuses every other %s tool with not_connected', async (role) => {
    const runtime = runtimeWith(role)
    const others = toolsByRole[role].filter((tool) => !tool.beforeConnection)
    expect(others.length).toBeGreaterThan(2)
    for (const tool of others) {
      const result = await callTool(tool.name, {}, runtime)
      expect(result).toMatchObject({ ok: false, tool: tool.name, reason: 'not_connected' })
      if (!result.ok) expect(result.next).toMatch(/start_pairing/)
    }
  })

  it('starts a pairing and returns the link, the code and the fingerprint', async () => {
    const result = await callTool('start_pairing', {}, runtimeWith('lab'))
    expect(result).toMatchObject({
      ok: true,
      data: {
        link: `https://platform.probono-lab.app/connect/${PAIRING_CODE}`,
        code: PAIRING_CODE,
        fingerprint: 'a1b2-c3d4-e5f6-0718',
        warning: expect.stringMatching(/same fingerprint/),
      },
    })
  })

  it('reads the connection, and asks for no restart once it is saved', async () => {
    let state: PairingState = { state: 'not_connected', path: '/connections/lab.json' }
    const runtime = runtimeWith('lab', { pairingStatus: async () => state })
    expect(await callTool('connection_status', {}, runtime)).toMatchObject({
      ok: true,
      data: { state: 'not_connected' },
    })
    state = connected()
    expect(await callTool('connection_status', {}, runtime)).toMatchObject({
      ok: true,
      data: {
        state: 'connected',
        accountId: '0.0.8001',
        ownerAccount: '0.0.8000',
        next: expect.stringMatching(/its name is not issued yet/),
      },
    })
    const after = await callTool('connection_status', {}, runtime)
    expect(after.ok && after.data).not.toHaveProperty('restartNeeded')
  })

  it('tells the agent what to do in its instructions', () => {
    expect(instructionsFor('donor', false)).toMatch(
      /not connected when the tools started.*start_pairing/s,
    )
    expect(instructionsFor('donor')).not.toMatch(/not connected/)
  })

  it('refuses to start a pairing while the owner has paused the agent', async () => {
    const runtime = runtimeWith('lab')
    runtime.isPaused = () => true
    expect(await callTool('start_pairing', {}, runtime)).toMatchObject({ reason: 'agent_paused' })
  })
})

describe('a tools server with a connection file', () => {
  it('uses the connection on its next start, and redacts the key', async () => {
    const where = place()
    const keyFile = join(where.dir, '0.0.8001.key')
    writeFileSync(keyFile, `${SECRET}\n`, { mode: 0o600 })
    const { connection } = connected()
    writeFileSync(join(where.dir, 'lab.json'), JSON.stringify({ ...connection, keyFile }))
    const runtime = runtimeWith('lab', {}, {}, where)
    expect(runtime.connected).toBe(true)
    expect(runtime.config.secrets).toContain(SECRET)
    expect((await callTool('application_status', {}, runtime)).ok).toBe(true)
  })

  it('reports a connected agent that started connected', async () => {
    const runtime = runtimeWith(
      'lab',
      { pairingStatus: async () => connected({ saved: false }) },
      { AGENT_ACCOUNT_ID: '0.0.8001' },
    )
    expect(runtime.connected).toBe(true)
    expect(await callTool('connection_status', {}, runtime)).toMatchObject({
      ok: true,
      data: { state: 'connected', accountId: '0.0.8001' },
    })
  })

  it('refuses to start when the connection names a key file that cannot be read', () => {
    const where = place()
    const { connection } = connected()
    writeFileSync(join(where.dir, 'lab.json'), JSON.stringify(connection))
    expect(() => runtimeWith('lab', {}, {}, where)).toThrow(/key file .* cannot be read/)
  })
})

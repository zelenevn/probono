import { mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { canonicalRequest } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { ENDPOINT, PAYER_ID, sampleRequest } from '../test/support/fixtures.ts'
import { FakeWorld } from '../test/support/world.ts'
import { formatUsdc, parseUsdc, runCli } from './cli.ts'

const key = PrivateKey.generateED25519()

let world: FakeWorld
let recordsDir: string
let out: string[]
let err: string[]

beforeEach(async () => {
  world = new FakeWorld()
  recordsDir = await mkdtemp(join(tmpdir(), 'probono-cli-'))
  out = []
  err = []
})

function run(args: string[], env: Record<string, string> = {}) {
  return runCli(args, {
    env: {
      AGENT_ACCOUNT_ID: PAYER_ID,
      AGENT_ACCOUNT_KEY: key.toStringDer(),
      PROBONO_RECORDS_DIR: recordsDir,
      ...env,
    },
    fetch: world.fetch,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  })
}

const promptArgs = [
  '--provider',
  ENDPOINT,
  '--prompt',
  'Name one prime number.',
  '--model',
  'stub-model',
  '--template',
  'chatml',
  '--seed',
  '7',
  '--max-tokens',
  '64',
]

describe('parseUsdc and formatUsdc', () => {
  it.each([
    ['0.01', 10_000n],
    ['1', 1_000_000n],
    ['0.000001', 1n],
    ['12.5', 12_500_000n],
  ])('reads %s USDC as %s units', (text, units) => {
    expect(parseUsdc(text)).toBe(units)
    expect(parseUsdc(formatUsdc(units))).toBe(units)
  })

  it.each(['', '-1', '0.0000001', '1e3', 'abc', '.5', '1.'])('refuses %j', (text) => {
    expect(() => parseUsdc(text)).toThrow()
  })

  it('formats units as USDC', () => {
    expect(formatUsdc(10_000n)).toBe('0.01')
    expect(formatUsdc(1_000_000n)).toBe('1')
  })
})

describe('probono quote', () => {
  it('prints the quote for a prompt', async () => {
    expect(await run(['quote', ...promptArgs])).toBe(0)
    expect(world.unpaid).toEqual([canonicalRequest(sampleRequest)])
    expect(out.join('\n')).toContain('0.01 USDC')
    expect(out.join('\n')).toContain('0.0.11718303')
  })

  it('reads the request from a file', async () => {
    const file = join(recordsDir, 'request.json')
    await writeFile(file, JSON.stringify(sampleRequest))
    expect(await run(['quote', '--provider', ENDPOINT, '--request', file])).toBe(0)
    expect(world.unpaid).toEqual([canonicalRequest(sampleRequest)])
  })

  it('needs no payer account', async () => {
    expect(await run(['quote', ...promptArgs], { AGENT_ACCOUNT_KEY: '' })).toBe(0)
  })

  it('refuses both a prompt and a request file', async () => {
    expect(await run(['quote', ...promptArgs, '--request', 'x.json'])).toBe(2)
    expect(world.unpaid).toHaveLength(0)
  })

  it('refuses a prompt without a model', async () => {
    expect(await run(['quote', '--provider', ENDPOINT, '--prompt', 'hi', '--template', 't'])).toBe(
      2,
    )
  })
})

describe('probono call', () => {
  it('pays and prints the answer, the transaction id and the HashScan link', async () => {
    expect(await run(['call', ...promptArgs, '--max-usdc', '0.05'])).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('2')
    expect(text).toMatch(/0\.0\.7162784-[0-9]+-[0-9]{9}/)
    expect(text).toMatch(
      /https:\/\/hashscan\.io\/testnet\/transaction\/0\.0\.7162784-[0-9]+-[0-9]{9}/,
    )
    expect(await readdir(recordsDir)).toHaveLength(1)
  })

  it('prints the answer and a record_failed warning when the record cannot be saved', async () => {
    const blocker = join(recordsDir, 'blocker')
    await writeFile(blocker, 'x')
    const code = await run(['call', ...promptArgs, '--max-usdc', '0.05'], {
      PROBONO_RECORDS_DIR: join(blocker, 'records'),
    })
    expect(code).toBe(0)
    expect(out.join('\n')).toMatch(/hashscan\.io\/testnet\/transaction\//)
    expect(err.join('\n')).toContain('record_failed')
    expect(err.join('\n')).toMatch(/0\.0\.7162784-[0-9]+-[0-9]{9}/)
  })

  it('refuses to pay without --max-usdc', async () => {
    expect(await run(['call', ...promptArgs])).toBe(2)
    expect(world.unpaid).toHaveLength(0)
  })

  it('reports a refusal with its reason code', async () => {
    expect(await run(['call', ...promptArgs, '--max-usdc', '0.001'])).toBe(1)
    expect(err.join('\n')).toContain('over_max_amount')
    expect(world.paid).toHaveLength(0)
  })

  it('refuses to run when the payer account is missing', async () => {
    expect(await run(['call', ...promptArgs, '--max-usdc', '0.05'], { AGENT_ACCOUNT_ID: '' })).toBe(
      1,
    )
    expect(err.join('\n')).toContain('AGENT_ACCOUNT_ID')
  })

  it('refuses any network but testnet', async () => {
    const code = await run(['call', ...promptArgs, '--max-usdc', '0.05'], {
      HEDERA_NETWORK: 'mainnet',
    })
    expect(code).toBe(1)
    expect(world.unpaid).toHaveLength(0)
  })

  it('never prints the payer key', async () => {
    await run(['call', ...promptArgs, '--max-usdc', '0.05'])
    await run(['call', ...promptArgs, '--max-usdc', '0.05'], { AGENT_ACCOUNT_KEY: 'zz-not-a-key' })
    const everything = [...out, ...err].join('\n')
    expect(everything).not.toContain(key.toStringDer())
    expect(everything).not.toContain(key.toStringRaw())
    expect(everything).not.toContain('zz-not-a-key')
  })
})

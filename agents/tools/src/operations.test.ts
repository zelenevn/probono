import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  ENDPOINT,
  PAY_TO,
  PAYER_ID,
  sampleRequest,
  standInNames,
} from '../test/support/fixtures.ts'
import { FakeWorld, failure } from '../test/support/world.ts'
import { namedCallFor, namedQuoteFor } from './operations.ts'

const PROVIDER = 'node-1.providers.probono.eth'

let world: FakeWorld
let dir: string

beforeEach(async () => {
  world = new FakeWorld()
  dir = await mkdtemp(join(tmpdir(), 'probono-operations-'))
})

async function contextResolvingTo(account: string) {
  const names = join(dir, 'names.json')
  await writeFile(
    names,
    JSON.stringify({
      block: 1,
      providers: { [PROVIDER]: { account, status: 'active', endpoints: { http: ENDPOINT } } },
    }),
  )
  return {
    env: {
      AGENT_ACCOUNT_ID: PAYER_ID,
      AGENT_ACCOUNT_KEY: PrivateKey.generateED25519().toStringDer(),
      ...standInNames(names),
      PROBONO_RECORDS_DIR: join(dir, 'records'),
    },
    fetch: world.fetch,
  }
}

describe('names with the default settings', () => {
  it('reads the provider from ENS, so a dead RPC is resolver_failed and nothing is quoted', async () => {
    const context = {
      env: {
        AGENT_ACCOUNT_ID: PAYER_ID,
        AGENT_ACCOUNT_KEY: PrivateKey.generateED25519().toStringDer(),
        SEPOLIA_RPC_URL: 'http://127.0.0.1:1',
        PROBONO_RECORDS_DIR: join(dir, 'records'),
      },
      fetch: world.fetch,
    }
    const error = await failure(namedQuoteFor(context, PROVIDER, sampleRequest))
    expect(error.reason).toBe('resolver_failed')
    expect(world.paid).toHaveLength(0)
  })
})

describe('the buyer pays only the account a provider’s name resolves to', () => {
  it('quotes a provider whose quote names its own account', async () => {
    const quote = await namedQuoteFor(await contextResolvingTo(PAY_TO), PROVIDER, sampleRequest)
    expect(quote.payTo).toBe(PAY_TO)
    expect(world.paid).toHaveLength(0)
  })

  it('refuses a quote that names another payee with quote_invalid', async () => {
    const context = await contextResolvingTo('0.0.4242')
    const error = await failure(namedQuoteFor(context, PROVIDER, sampleRequest))
    expect(error.reason).toBe('quote_invalid')
  })

  it('pays a provider whose quote names its own account', async () => {
    const context = await contextResolvingTo(PAY_TO)
    const result = await namedCallFor(context, PROVIDER, sampleRequest, 50_000n)
    expect(result.payTo).toBe(PAY_TO)
    expect(world.paid).toHaveLength(1)
  })

  it('refuses to sign a payment to another payee, so nothing is sent', async () => {
    const context = await contextResolvingTo('0.0.4242')
    const error = await failure(namedCallFor(context, PROVIDER, sampleRequest, 50_000n))
    expect(error.reason).toBe('quote_invalid')
    expect(error.transactionId).toBeUndefined()
    expect(world.paid).toHaveLength(0)
  })
})

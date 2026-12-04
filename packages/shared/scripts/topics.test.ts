import { describe, expect, it } from 'vitest'
import { config } from '../src/config.ts'
import { topicsToCreate } from './topics.ts'

const empty = {
  ...config,
  topics: {
    requests: { id: '', memo: 'probono:requests:v1' },
    receipts: { id: '', memo: 'probono:receipts:v1' },
  },
}

describe('topicsToCreate', () => {
  it('creates both topics when the config holds no ids', () => {
    expect(topicsToCreate(empty, {})).toEqual(['requests', 'receipts'])
  })

  it('does nothing when both ids are present', () => {
    const full = {
      ...empty,
      topics: {
        requests: { id: '0.0.10', memo: 'probono:requests:v1' },
        receipts: { id: '0.0.11', memo: 'probono:receipts:v1' },
      },
    }
    expect(topicsToCreate(full, {})).toEqual([])
  })

  it('creates only the missing topic after a half-finished run', () => {
    const half = {
      ...empty,
      topics: { ...empty.topics, requests: { ...empty.topics.requests, id: '0.0.10' } },
    }
    expect(topicsToCreate(half, {})).toEqual(['receipts'])
  })

  it('refuses a config for another network', () => {
    expect(() => topicsToCreate({ ...empty, network: 'mainnet' as 'testnet' }, {})).toThrow(
      /testnet/,
    )
  })

  it('refuses when HEDERA_NETWORK names another network', () => {
    expect(() => topicsToCreate(empty, { HEDERA_NETWORK: 'mainnet' })).toThrow(/testnet/)
  })

  it('refuses when HEDERA_MIRROR_URL points elsewhere', () => {
    expect(() =>
      topicsToCreate(empty, { HEDERA_MIRROR_URL: 'https://mainnet.mirrornode.hedera.com' }),
    ).toThrow(/testnet/)
  })

  it('accepts the testnet values from .env.example', () => {
    expect(
      topicsToCreate(empty, {
        HEDERA_NETWORK: 'testnet',
        HEDERA_MIRROR_URL: 'https://testnet.mirrornode.hedera.com/',
      }),
    ).toEqual(['requests', 'receipts'])
  })
})

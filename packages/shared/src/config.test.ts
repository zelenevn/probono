import { describe, expect, it } from 'vitest'
import { readPackageJson } from '../test/support/fixtures.ts'
import { config } from './config.ts'
import { validateConfig } from './schemas.ts'

describe('config', () => {
  it('matches config/probono.json', () => {
    expect(config).toEqual(readPackageJson('config/probono.json'))
  })

  it('satisfies schemas/config.json', () => {
    expect(validateConfig(config)).toBe(true)
  })

  it('carries the settled facts', () => {
    expect(config).toMatchObject({
      network: 'testnet',
      mirrorNodeUrl: 'https://testnet.mirrornode.hedera.com',
      usdc: { tokenId: '0.0.429274', decimals: 6 },
      facilitator: { url: 'https://api.testnet.blocky402.com', feePayer: '0.0.7162784' },
      topics: {
        requests: { memo: 'probono:requests:v1' },
        receipts: { memo: 'probono:receipts:v1' },
      },
    })
  })
})

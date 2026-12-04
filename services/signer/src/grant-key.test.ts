import { PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { describeGrantKey } from './grant-key.ts'

const policy = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const policyHex = policy.toStringRaw()

describe('describeGrantKey', () => {
  it('names the structure and every key with its role', () => {
    expect(describeGrantKey({ policy, lab, refund })).toEqual({
      summary: 'policy AND (lab OR refund)',
      keyList: {
        requires: 'all',
        keys: [
          { role: 'policy', type: 'ED25519', key: policyHex },
          {
            threshold: 1,
            keys: [
              { role: 'lab', type: 'ED25519', key: lab.toStringRaw() },
              { role: 'refund', type: 'ED25519', key: refund.toStringRaw() },
            ],
          },
        ],
      },
    })
  })
})

import { KeyList, type PublicKey } from '@hiero-ledger/sdk'
import type { SimpleKeyType } from './grant-key-check.ts'

export type GrantPublicKeys = { policy: PublicKey; lab: PublicKey; refund: PublicKey }

type DescribedKey = { role: 'policy' | 'lab' | 'refund'; type: SimpleKeyType; key: string }

export type GrantKeyDescription = {
  summary: 'policy AND (lab OR refund)'
  keyList: {
    requires: 'all'
    keys: [DescribedKey, { threshold: 1; keys: [DescribedKey, DescribedKey] }]
  }
}

export function publicKeyType(key: PublicKey): SimpleKeyType {
  if (key.type === 'ED25519') return 'ED25519'
  if (key.type === 'secp256k1') return 'ECDSA_SECP256K1'
  throw new RangeError(`unsupported public key type ${key.type}`)
}

export function buildGrantKey({ policy, lab, refund }: GrantPublicKeys): KeyList {
  return new KeyList([policy, new KeyList([lab, refund], 1)])
}

function described(role: DescribedKey['role'], key: PublicKey): DescribedKey {
  return { role, type: publicKeyType(key), key: key.toStringRaw() }
}

export function describeGrantKey({ policy, lab, refund }: GrantPublicKeys): GrantKeyDescription {
  return {
    summary: 'policy AND (lab OR refund)',
    keyList: {
      requires: 'all',
      keys: [
        described('policy', policy),
        { threshold: 1, keys: [described('lab', lab), described('refund', refund)] },
      ],
    },
  }
}

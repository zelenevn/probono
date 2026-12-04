import { proto } from '@hiero-ledger/proto'
import { type Key, KeyList, type PublicKey } from '@hiero-ledger/sdk'

export function mirrorForm(key: Key) {
  const bytes = proto.Key.encode(key._toProtobufKey()).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(bytes).toString('hex') }
}

export function buildGrantKey(keys: { policy: PublicKey; lab: PublicKey; refund: PublicKey }) {
  return new KeyList([keys.policy, new KeyList([keys.lab, keys.refund], 1)])
}

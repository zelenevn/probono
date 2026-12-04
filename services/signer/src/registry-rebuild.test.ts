import { proto } from '@hiero-ledger/proto'
import { PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { buildGrantKey } from './grant-key.ts'
import type { LedgerTransaction, MirrorAccount } from './mirror.ts'
import {
  type CreatedAccount,
  creationMemo,
  grantAccountMemo,
  parseCreationMemo,
  rebuildRegistry,
} from './registry-rebuild.ts'

const OPERATOR = '0.0.700'
const policy = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey
const policyHex = policy.toStringRaw()

function mirrorKey(labKey = lab, policyKey = policy) {
  const key = buildGrantKey({ policy: policyKey, lab: labKey, refund })
  const bytes = proto.Key.encode(key._toProtobufKey()).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(bytes).toString('hex') }
}

function created(
  grantId: string,
  accountId: string,
  overrides: { creation?: Partial<LedgerTransaction>; account?: Partial<MirrorAccount> } = {},
): CreatedAccount {
  return {
    creation: {
      transactionId: `${OPERATOR}-1796388464-224064575`,
      consensusTimestamp: '1796388471.224677920',
      result: 'SUCCESS',
      name: 'CRYPTOCREATEACCOUNT',
      memo: creationMemo(grantId, '0.0.600'),
      entityId: accountId,
      tokenTransfers: [],
      ...overrides.creation,
    },
    account: {
      accountId,
      memo: grantAccountMemo(grantId),
      key: mirrorKey(),
      createdTimestamp: '1796388471.224677920',
      deleted: false,
      ...overrides.account,
    },
  }
}

describe('memos', () => {
  it('writes the account memo the brief prescribes', () => {
    expect(grantAccountMemo('grant-0123')).toBe('probono:grant:grant-0123')
  })

  it('round-trips the creation memo', () => {
    expect(parseCreationMemo(creationMemo('grant-0123', '0.0.600'))).toEqual({
      grantId: 'grant-0123',
      labAccountId: '0.0.600',
    })
  })

  it.each([
    'probono:spike:nested-key',
    'probono:grant:grant-0123',
    'probono:grant:GRANT lab:0.0.600',
    'probono:grant:grant-0123 lab:600',
    '',
  ])('does not read %j as a creation memo', (memo) => {
    expect(parseCreationMemo(memo)).toBeNull()
  })

  it('keeps the creation memo within the 100-byte limit for the longest grant ID', () => {
    expect(
      Buffer.byteLength(creationMemo('a'.repeat(40), '0.0.9223372036854775807')),
    ).toBeLessThanOrEqual(100)
  })
})

describe('rebuildRegistry', () => {
  it('rebuilds a record from the memos and the account key', () => {
    expect(rebuildRegistry([created('grant-0001', '0.0.1001')], OPERATOR, policyHex)).toEqual({
      grants: [
        {
          grantId: 'grant-0001',
          accountId: '0.0.1001',
          labGrantKey: lab.toStringRaw(),
          labAccountId: '0.0.600',
        },
      ],
      skipped: [],
      otherPolicy: [],
    })
  })

  it('ignores account creations without a grant memo', () => {
    const other = created('grant-0002', '0.0.1002', { creation: { memo: '' } })
    expect(rebuildRegistry([other], OPERATOR, policyHex)).toEqual({
      grants: [],
      skipped: [],
      otherPolicy: [],
    })
  })

  it.each([
    [
      'a failed creation',
      { creation: { result: 'INSUFFICIENT_PAYER_BALANCE' } },
      'creation_failed',
    ],
    [
      'a creation paid by another account',
      { creation: { transactionId: '0.0.701-1-000000000' } },
      'not_created_by_operator',
    ],
    ['a creation with no entity', { creation: { entityId: null } }, 'no_account'],
    [
      'an account memo that does not match',
      { account: { memo: 'probono:grant:grant-9999' } },
      'account_memo_mismatch',
    ],
    ['a deleted account', { account: { deleted: true } }, 'account_deleted'],
    [
      'a key of another structure',
      { account: { key: { _type: 'ED25519', key: policyHex } } },
      'malformed_key',
    ],
  ])('skips %s and says why', (_name, overrides, reason) => {
    const result = rebuildRegistry(
      [created('grant-0003', '0.0.1003', overrides)],
      OPERATOR,
      policyHex,
    )
    expect(result.grants).toEqual([])
    expect(result.skipped).toEqual([
      { accountId: expect.any(String), grantId: 'grant-0003', reason },
    ])
  })

  it('lists a grant account under another policy key apart from the skipped ones', () => {
    const other = created('grant-0005', '0.0.1005', {
      account: { key: mirrorKey(lab, PrivateKey.generateED25519().publicKey) },
    })
    expect(rebuildRegistry([other], OPERATOR, policyHex)).toEqual({
      grants: [],
      skipped: [],
      otherPolicy: [
        { accountId: '0.0.1005', grantId: 'grant-0005', reason: 'policy_key_mismatch' },
      ],
    })
  })

  it('fails loudly when two accounts claim the same grant ID', () => {
    expect(() =>
      rebuildRegistry(
        [created('grant-0004', '0.0.1004'), created('grant-0004', '0.0.1005')],
        OPERATOR,
        policyHex,
      ),
    ).toThrow(/grant-0004/)
  })
})

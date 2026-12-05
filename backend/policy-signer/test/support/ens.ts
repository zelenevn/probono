import type { GrantRequest } from '@probono/shared'
import type { EnsTextClient } from '@probono/shared/ens'
import { ContractFunctionRevertedError, encodeErrorResult } from 'viem'
import { deriveGrantState, type GrantLedger } from '../../src/grant-state.ts'
import { FEE_PAYER, topicMessage, usdcTransfer } from './payments.ts'

export const ENS_READ_BLOCK = 12_270_469
export const OPEN_MODELS = 'open-models.providers.probono.eth'
export const RETIRED_NODE = 'retired-node.providers.probono.eth'
export const PAUSED_NODE = 'paused-node.providers.probono.eth'
export const ACCOUNTLESS_NODE = 'accountless.providers.probono.eth'
export const MISSING_NODE = 'nobody-here.providers.probono.eth'
export const LAB_NAMESPACE_TWIN = 'open-models.labs.probono.eth'
export const OPEN_MODELS_ACCOUNT = '0.0.11718303'

export type EnsRecords = Record<string, Record<string, string>>

export const liveLikeRecords: EnsRecords = {
  [OPEN_MODELS]: { 'hedera.account': OPEN_MODELS_ACCOUNT, status: 'active' },
  [RETIRED_NODE]: { 'hedera.account': OPEN_MODELS_ACCOUNT, status: 'delisted' },
  [PAUSED_NODE]: { 'hedera.account': OPEN_MODELS_ACCOUNT, status: 'paused' },
  [ACCOUNTLESS_NODE]: { status: 'active', models: 'llama-3.3-70b' },
  [LAB_NAMESPACE_TWIN]: { 'hedera.account': OPEN_MODELS_ACCOUNT, status: 'active' },
}

export type FakeEnsClient = EnsTextClient & { reads: string[] }

export function fakeEnsClient(records: EnsRecords, block = ENS_READ_BLOCK): FakeEnsClient {
  const reads: string[] = []
  return {
    reads,
    getBlockNumber: async () => BigInt(block),
    getEnsText: async ({ name, key }) => {
      reads.push(name)
      return records[name]?.[key] ?? null
    },
  }
}

const universalResolverErrors = [
  {
    type: 'error',
    name: 'HttpError',
    inputs: [
      { name: 'status', type: 'uint16' },
      { name: 'message', type: 'string' },
    ],
  },
  { type: 'error', name: 'ResolverNotFound', inputs: [{ name: 'name', type: 'bytes' }] },
  {
    type: 'error',
    name: 'ResolverNotContract',
    inputs: [
      { name: 'name', type: 'bytes' },
      { name: 'resolver', type: 'address' },
    ],
  },
  { type: 'error', name: 'ResolverError', inputs: [{ name: 'errorData', type: 'bytes' }] },
] as const

export type ResolverRevert = (typeof universalResolverErrors)[number]['name']

const revertArgs = {
  HttpError: [503, 'gateway unavailable'],
  ResolverNotFound: ['0x00'],
  ResolverNotContract: ['0x00', '0x0000000000000000000000000000000000000001'],
  ResolverError: ['0x'],
} as const

export function resolverRevert(errorName: ResolverRevert): ContractFunctionRevertedError {
  const data = encodeErrorResult({
    abi: universalResolverErrors,
    errorName,
    args: revertArgs[errorName],
  } as Parameters<typeof encodeErrorResult>[0])
  return new ContractFunctionRevertedError({
    abi: universalResolverErrors,
    data,
    functionName: 'resolve',
  })
}

export type ViemLikeClient = {
  getBlockNumber(): Promise<bigint>
  getEnsText(args: {
    name: string
    key: string
    blockNumber?: bigint
    strict?: boolean
  }): Promise<string | null>
  strictFlags: (boolean | undefined)[]
}

export function revertingViemClient(errorName: ResolverRevert): ViemLikeClient {
  const strictFlags: (boolean | undefined)[] = []
  return {
    strictFlags,
    getBlockNumber: async () => BigInt(ENS_READ_BLOCK),
    getEnsText: async ({ strict }) => {
      strictFlags.push(strict)
      throw resolverRevert(errorName)
    },
  }
}

export function failingEnsClient(detail: string): EnsTextClient {
  return {
    getBlockNumber: async () => {
      throw new Error(detail)
    },
    getEnsText: async () => {
      throw new Error(detail)
    },
  }
}

const GRANT = '0.0.500'
const LAB = '0.0.600'
const OPERATOR = '0.0.700'
const DONOR = '0.0.801'
export const ENS_GRANT_ID = 'grant-ens-0001'
export const ENS_UNIT_PRICE = 10_000n
export const ENS_LEDGER_NOW = 500

export function ledgerPlanning(providers: readonly string[]): GrantLedger {
  const plan = providers.map((provider) => ({
    provider,
    model: 'small',
    calls: 1,
    unitPrice: ENS_UNIT_PRICE.toString(),
  }))
  const budget = ENS_UNIT_PRICE * BigInt(plan.length)
  const terms: GrantRequest = {
    v: 1,
    type: 'grant.request',
    grantId: ENS_GRANT_ID,
    lab: 'lab-a.labs.probono.eth',
    title: 'ENS decision test',
    specUri: 'https://example.org/spec.md',
    specHash: 'a'.repeat(64),
    plan,
    budget: budget.toString(),
    fundBy: 1_000,
    spendBy: 2_000,
    account: GRANT,
  }
  return deriveGrantState({
    grant: { grantId: ENS_GRANT_ID, accountId: GRANT, labAccountId: LAB },
    parties: { operatorAccountId: OPERATOR, facilitatorFeePayer: FEE_PAYER },
    transfers: [usdcTransfer(DONOR, DONOR, GRANT, budget, 200)],
    messages: [topicMessage(terms, LAB, 100)],
    balance: 0n,
    now: ENS_LEDGER_NOW,
  })
}

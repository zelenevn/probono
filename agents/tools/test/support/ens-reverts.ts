import { ContractFunctionRevertedError, encodeErrorResult } from 'viem'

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

export type RevertingClient = {
  getBlockNumber(): Promise<bigint>
  getEnsText(args: {
    name: string
    key: string
    blockNumber?: bigint
    strict?: boolean
  }): Promise<string | null>
  strictFlags: (boolean | undefined)[]
}

export function revertingViemClient(errorName: ResolverRevert): RevertingClient {
  const strictFlags: (boolean | undefined)[] = []
  return {
    strictFlags,
    getBlockNumber: async () => 12_270_469n,
    getEnsText: async ({ strict }) => {
      strictFlags.push(strict)
      throw resolverRevert(errorName)
    },
  }
}

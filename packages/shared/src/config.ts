import { configDocument } from './generated.ts'

export type TopicConfig = { id: string; memo: string }

export type EnsConfig = {
  chainId: 11155111
  parent: string
  /** The operator address: owns the parent and holds every write role on its resolver. */
  operator: `0x${string}`
  namespaces: string[]
  indexKey: string
  endpointProtocols: string[]
}

export type Config = {
  network: 'testnet'
  mirrorNodeUrl: string
  topics: { requests: TopicConfig; receipts: TopicConfig }
  usdc: { tokenId: string; decimals: number }
  facilitator: { url: string; feePayer: string }
  ens: EnsConfig
}

export const config: Config = configDocument as Config

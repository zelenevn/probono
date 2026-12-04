import { configDocument } from './generated.ts'

export type TopicConfig = { id: string; memo: string }

export type Config = {
  network: 'testnet'
  mirrorNodeUrl: string
  topics: { requests: TopicConfig; receipts: TopicConfig }
  usdc: { tokenId: string; decimals: number }
  facilitator: { url: string; feePayer: string }
}

export const config: Config = configDocument as Config

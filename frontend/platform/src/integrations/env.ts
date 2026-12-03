import { z } from 'zod'

const schema = z.object({
  VITE_INDEXER_URL: z.url().default('http://localhost:8084'),
  VITE_LANDING_URL: z.url().default('http://localhost:5173'),
  VITE_SEPOLIA_RPC_URL: z.union([z.url(), z.literal('')]).default(''),
  VITE_MOCKS: z.enum(['0', '1']).default('0'),
})

const parsed = schema.parse(import.meta.env)

export const env = {
  indexerUrl: parsed.VITE_INDEXER_URL.replace(/\/$/, ''),
  landingUrl: parsed.VITE_LANDING_URL,
  sepoliaRpcUrl: parsed.VITE_SEPOLIA_RPC_URL || undefined,
  mocks: parsed.VITE_MOCKS === '1',
}

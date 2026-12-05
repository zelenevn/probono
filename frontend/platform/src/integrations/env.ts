import { z } from 'zod'

const schema = z.object({
  VITE_INDEXER_URL: z.url().default('http://localhost:8084'),
  VITE_LANDING_URL: z.url().default('http://localhost:5173'),
  VITE_SEPOLIA_RPC_URL: z.union([z.url(), z.literal('')]).default(''),
  VITE_MOCKS: z.enum(['0', '1']).default('0'),
  // Public Reown (WalletConnect) project ID. Empty: the Connect button stays disabled.
  VITE_REOWN_PROJECT_ID: z.string().trim().default(''),
  // The platform API (config, applications, verification, specs and reports). Empty: GET /config
  // is unavailable and applications go to the platform Worker's /api/applications.
  VITE_PLATFORM_API_URL: z.union([z.url(), z.literal('')]).default(''),
})

const parsed = schema.parse(import.meta.env)

export const env = {
  indexerUrl: parsed.VITE_INDEXER_URL.replace(/\/$/, ''),
  landingUrl: parsed.VITE_LANDING_URL,
  sepoliaRpcUrl: parsed.VITE_SEPOLIA_RPC_URL || undefined,
  mocks: parsed.VITE_MOCKS === '1',
  reownProjectId: parsed.VITE_REOWN_PROJECT_ID,
  // With sample data, MSW answers the platform API at its local address.
  platformApiUrl:
    parsed.VITE_PLATFORM_API_URL.replace(/\/$/, '') ||
    (parsed.VITE_MOCKS === '1' ? 'http://localhost:8087' : undefined),
}

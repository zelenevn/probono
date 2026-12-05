export const DEFAULT_MODEL = 'llama3.2:3b'
export const UNIT_PRICE_UNITS = 1_000n
export const MAX_OUTPUT_TOKENS = 256
export const GRANT_CALLS = 2
export const BUDGET_UNITS = UNIT_PRICE_UNITS * BigInt(GRANT_CALLS)
export const PER_CALL_CAP_USDC = '0.01'

export const LAB_USDC_UNITS = 5_000n
export const DONOR_USDC_UNITS = 3_000n
export const LAB_HBAR = 3
export const DONOR_HBAR = 3
export const PROVIDER_HBAR = 2

export const MIN_OPERATOR_HBAR_TINYBARS = 30_00000000n
export const MIN_OPERATOR_USDC_UNITS = LAB_USDC_UNITS + DONOR_USDC_UNITS

export const NAMES = {
  lab: 'lab.labs.probono.eth',
  donor: 'donor.donors.probono.eth',
  provider: 'provider.providers.probono.eth',
} as const

export const PORTS = { signer: 8081, gateway: 8083, indexer: 8084 } as const

export function gatewayBaseUrl(port: number = PORTS.gateway): string {
  return `http://127.0.0.1:${port}/v1`
}

export function gatewayEndpoint(port: number = PORTS.gateway): string {
  return `${gatewayBaseUrl(port)}/chat/completions`
}

export const TOPIC_MEMOS = {
  requests: 'probono:local:requests',
  receipts: 'probono:local:receipts',
} as const

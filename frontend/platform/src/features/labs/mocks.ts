import type { HttpHandler } from 'msw'
import { handlers as signer } from './signerMocks'

// Sample responses for this feature, replayed by MSW when VITE_MOCKS=1. There is no lab usage
// endpoint: /labs/:ensName reads the grant list and the policy signer (signerMocks.ts).
export const handlers: HttpHandler[] = [...signer]

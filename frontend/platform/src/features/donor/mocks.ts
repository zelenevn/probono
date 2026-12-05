import type { HttpHandler } from 'msw'
import { mirrorAccountHandlers } from '../owner/mocks'
import { sampleDonor } from './fixtures'

// Sample responses for this feature, replayed by MSW when VITE_MOCKS=1. The donor's activity
// comes from sample feed messages (sample.ts); only the sample agent account's Mirror Node
// reads are answered here, so every other Mirror Node read stays live.
export const handlers: HttpHandler[] = mirrorAccountHandlers({
  accountId: sampleDonor.agentAccount,
  tinybars: sampleDonor.balances.hbar.value,
  usdc: sampleDonor.balances.usdc.value,
  key: null,
})

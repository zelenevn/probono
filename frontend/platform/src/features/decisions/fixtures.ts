import type { z } from 'zod'
import { sampleAt } from '../../shared/sampleTime'
import type { decision } from './api'

// Sample `treasury.decision` records as the indexer would send them (wire format:
// amounts are integer strings in the smallest unit, HBAR has 8 decimals, USDC 6).

type DecisionWire = z.input<typeof decision>

export const SAMPLE_DONOR = 'open-science-fund.donors.probono.eth'
const DECISION_TOPIC = '0.0.4851000'

const hbar = (value: string) => ({ value, decimals: 8, symbol: 'HBAR' })
const usdc = (value: string) => ({ value, decimals: 6, symbol: 'USDC' })

export const approvedDecision: DecisionWire = {
  decisionId: 'dec-0031',
  donor: SAMPLE_DONOR,
  proposedAt: sampleAt('2025-12-03T14:01:40Z'),
  policyHash: '0x9c41e7a0d25b8f3361c4a7e09b15d2f0a8e6c3b47d1f925e0c8a6b3d4e7f1a29',
  inputsHash: '0x3f7b2a91c8e04d6f5a1b9c2e7d8f0a3b6c4e5d1f2a9b8c7e0d3f6a5b4c2e1d07',
  grantId: '0151',
  quote: {
    usdcPerHbar: '0.18420',
    expectedOut: usdc('92100000'),
    venue: 'SaucerSwap testnet',
    quotedAt: sampleAt('2025-12-03T14:01:18Z'),
  },
  slippageLimitBps: 100,
  action: 'swap_part',
  amount: hbar('50000000000'),
  reason:
    'Grant 0151 passed all five checks and asks for 100.00 USDC. The agent holds 30.12 USDC, so it swaps 500 HBAR to cover the rest.',
  verdict: 'approved',
  failedRule: null,
  rules: [
    {
      rule: 'mandate',
      result: 'pass',
      detail:
        'Grant 0151 passed all five checks. 100.00 USDC fits the 150.00 USDC cap and the 380.00 USDC the grant still needed.',
      reason: null,
    },
    {
      rule: 'maxQuoteAgeSec',
      result: 'pass',
      detail: 'The quote is 22 seconds old. Quotes older than 60 seconds are refused.',
      reason: null,
    },
    {
      rule: 'maxSlippageBps',
      result: 'pass',
      detail: 'Minimum out is set 1.0% below the quote. The limit is 1.0%.',
      reason: null,
    },
    {
      rule: 'maxSwapHbar',
      result: 'pass',
      detail: '500 HBAR is within the 1,000 HBAR limit per swap and keeps the 50 HBAR reserve.',
      reason: null,
    },
  ],
  record: { topicId: DECISION_TOPIC, sequence: 31 },
  swap: {
    hbarIn: hbar('50000000000'),
    usdcOut: usdc('91962400'),
    minOut: usdc('91179000'),
    txId: '0.0.4790321-1764770512-204118734',
    executedAt: sampleAt('2025-12-03T14:01:52Z'),
  },
}

export const rejectedDecision: DecisionWire = {
  decisionId: 'dec-0032',
  donor: SAMPLE_DONOR,
  proposedAt: sampleAt('2025-12-03T16:20:05Z'),
  policyHash: '0x9c41e7a0d25b8f3361c4a7e09b15d2f0a8e6c3b47d1f925e0c8a6b3d4e7f1a29',
  inputsHash: '0x81d0c6e2b7a94f3d5e2a1c0b9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f09',
  grantId: '0156',
  quote: {
    usdcPerHbar: '0.18310',
    expectedOut: usdc('146480000'),
    venue: 'SaucerSwap testnet',
    quotedAt: sampleAt('2025-12-03T16:19:24Z'),
  },
  slippageLimitBps: 250,
  action: 'swap_full',
  amount: hbar('80000000000'),
  reason:
    'Grant 0156 passed all five checks and asks for 140.00 USDC. The pool is thin, so the agent proposed a 2.5% slippage limit.',
  verdict: 'rejected',
  failedRule: 'maxSlippageBps',
  rules: [
    {
      rule: 'mandate',
      result: 'pass',
      detail: 'Grant 0156 passed all five checks. 140.00 USDC fits the cap.',
      reason: null,
    },
    {
      rule: 'maxQuoteAgeSec',
      result: 'pass',
      detail: 'The quote is 41 seconds old.',
      reason: null,
    },
    {
      rule: 'maxSlippageBps',
      result: 'fail',
      detail: 'The proposal asked for a 2.5% slippage limit.',
      reason: 'The donor limit is 1.0%. The swap was not sent.',
    },
    {
      rule: 'maxSwapHbar',
      result: 'pass',
      detail: '800 HBAR is within the 1,000 HBAR limit per swap.',
      reason: null,
    },
  ],
  record: { topicId: DECISION_TOPIC, sequence: 32 },
  swap: null,
}

export const sampleDecisions = [approvedDecision, rejectedDecision]

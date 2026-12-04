import { formatUsdc } from '@probono/tools'
import { z } from 'zod'
import { transaction } from './results.ts'
import { promptRequest, type ToolSpec, usdcInput } from './tools.ts'

const REFUSALS_ARE_RESULTS =
  'A refusal is a normal result with ok false, a reason code and a next step; read them before acting.'

const question = {
  provider: z
    .string()
    .min(1)
    .describe('The provider’s name, like node-1.probono.eth, as listed in the name directory'),
  model: z.string().min(1).max(64).describe('The model ID the provider sells'),
  prompt: z.string().min(1).max(50_000).describe('The whole task; the model sees nothing else'),
  max_tokens: z.number().int().min(1).max(4096).optional().describe('Longest answer, default 256'),
  template: z.string().min(1).optional().describe('Prompt template, default chatml'),
}

const quoteQuestion: ToolSpec = {
  name: 'quote_question',
  title: 'Price one question before buying it',
  description: `Ask a Probono provider what one exact question to one model would cost, in USDC, without paying. Use it before ask to choose a model and to set max_usdc. Free: the provider sees the question but nothing is paid. Refusals such as name_unresolved or provider_not_active mean this provider cannot be used. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object(question),
  textFields: ['prompt'],
  run: async (input, { backend }) => {
    const quote = await backend.namedQuote(String(input.provider), promptRequest(input))
    return {
      data: {
        provider: input.provider,
        model: input.model,
        priceUsdc: formatUsdc(quote.amount),
        payTo: quote.payTo,
      },
    }
  },
}

const ask: ToolSpec = {
  name: 'ask',
  title: 'Buy one answer from a stronger model',
  description: `Buy inference: send one question to one model of a Probono provider and get its answer, paid in USDC from this account. You must give max_usdc, the most this question may cost; a higher price is refused before anything is paid. Costs the quoted price. Returns the answer, the amount and the payment transaction. ${REFUSALS_ARE_RESULTS}`,
  kind: 'spend',
  input: z.object({
    ...question,
    max_usdc: z.string().describe('The most this question may cost, in USDC, like "0.01"'),
  }),
  textFields: ['prompt'],
  spendCap: (input) => usdcInput(String(input.max_usdc), 'max_usdc'),
  run: async (input, { backend }) => {
    const result = await backend.namedCall(
      String(input.provider),
      promptRequest(input),
      usdcInput(String(input.max_usdc), 'max_usdc'),
    )
    return {
      data: {
        answer: result.answer,
        paidUsdc: formatUsdc(result.amount),
        payTo: result.payTo,
        warning: result.warning ? `${result.warning.reason}: ${result.warning.detail}` : null,
      },
      transactions: [transaction('payment for this question', result.transactionId)],
      spent: result.amount,
    }
  },
}

const budget: ToolSpec = {
  name: 'budget',
  title: 'Show spending and what is left',
  description: `Show what this session has spent, what the owner’s session ceiling still allows, how many paid questions are left, and the account’s USDC balance. Free and read-only. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({}),
  run: async (_input, { backend, session }) => ({
    data: { session: session.snapshot(), balanceUsdc: formatUsdc(await backend.usdcBalance()) },
  }),
}

export const buyerTools: readonly ToolSpec[] = [quoteQuestion, ask, budget]

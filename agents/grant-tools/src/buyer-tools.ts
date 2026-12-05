import { formatUsdc } from '@probono/tools'
import { z } from 'zod'
import { applicationTools } from './application-tools.ts'
import { maxUsdc, noInput, question, REFUSALS_ARE_RESULTS, warningText } from './fields.ts'
import { transaction } from './results.ts'
import { defineTool, promptRequest, type ToolSpec, usdcInput } from './tools.ts'

const quoteQuestion = defineTool({
  name: 'quote_question',
  title: 'Price one question before buying it',
  description: `Ask a Probono provider what one exact question to one model would cost, in USDC, without paying. Use it before ask to choose a model and to set max_usdc. Free: the provider sees the question but nothing is paid. Refusals such as name_unresolved or provider_not_active mean this provider cannot be used. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object(question),
  textFields: ['prompt'],
  run: async (input, { backend }) => {
    const quote = await backend.namedQuote(input.provider, promptRequest(input))
    return {
      data: {
        provider: input.provider,
        model: input.model,
        priceUsdc: formatUsdc(quote.amount),
        payTo: quote.payTo,
      },
    }
  },
})

const ask = defineTool({
  name: 'ask',
  title: 'Buy one answer from a stronger model',
  description: `Buy inference: send one question to one model of a Probono provider and get its answer, paid in USDC from this account. You must give max_usdc, the most this question may cost; a higher price is refused before anything is paid. Costs the quoted price. Returns the answer, the amount and the payment transaction. ${REFUSALS_ARE_RESULTS}`,
  kind: 'spend',
  asset: 'usdc',
  input: z.object({
    ...question,
    max_usdc: maxUsdc,
  }),
  textFields: ['prompt'],
  spendCap: (input) => usdcInput(input.max_usdc, 'max_usdc'),
  run: async (input, { backend, limit, moved }) => {
    const result = await backend.namedCall(input.provider, promptRequest(input), limit)
    moved(result.amount)
    return {
      data: {
        answer: result.answer,
        paidUsdc: formatUsdc(result.amount),
        payTo: result.payTo,
        warning: warningText(result.warning),
      },
      transactions: [transaction('payment for this question', result.transactionId)],
    }
  },
})

const budget = defineTool({
  name: 'budget',
  title: 'Show spending and what is left',
  description: `Show what this session has spent, what the owner’s session ceiling still allows, how many paid questions are left, and the account’s USDC balance. Free and read-only. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: noInput,
  run: async (_input, { backend, session }) => ({
    data: { session: session.snapshot(), balanceUsdc: formatUsdc(await backend.usdcBalance()) },
  }),
})

export const buyerTools: readonly ToolSpec[] = [quoteQuestion, ask, budget, ...applicationTools]

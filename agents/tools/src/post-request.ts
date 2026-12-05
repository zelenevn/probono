import type { GrantRequest } from '@probono/shared'
import { loadGrantKey } from './grant-keys.ts'
import type { NameResolver } from './names.ts'
import { livePrice, type QuoteFn } from './price-probe.ts'
import { type PostMessage, type Published, publish } from './publish.ts'

export type PlanInput = { provider: string; model: string; calls: number }

export type PostRequestInput = {
  grantId: string
  title: string
  specUri: string
  specHash: string
  fundBy: number
  spendBy: number
  plan: PlanInput[]
}

export type PostRequestDeps = {
  keysDir: string
  labName: string
  resolve: NameResolver
  quote?: QuoteFn
  post: PostMessage
}

type PlanLine = GrantRequest['plan'][number]

async function pricedLine(line: PlanInput, deps: PostRequestDeps): Promise<PlanLine> {
  const { unitPrice } = await livePrice(line.provider, line.model, deps)
  return { ...line, unitPrice: unitPrice.toString() }
}

function budgetOf(plan: PlanLine[]): string {
  return plan
    .reduce((sum, line) => sum + BigInt(line.calls) * BigInt(line.unitPrice), 0n)
    .toString()
}

export async function postRequest(
  input: PostRequestInput,
  deps: PostRequestDeps,
): Promise<Published<GrantRequest>> {
  const grant = await loadGrantKey(deps.keysDir, input.grantId)
  const plan: PlanLine[] = []
  for (const line of input.plan) plan.push(await pricedLine(line, deps))
  const message: GrantRequest = {
    v: 1,
    type: 'grant.request',
    grantId: input.grantId,
    lab: deps.labName,
    title: input.title,
    specUri: input.specUri,
    specHash: input.specHash,
    plan,
    budget: budgetOf(plan),
    fundBy: input.fundBy,
    spendBy: input.spendBy,
    account: grant.accountId,
  }
  return publish(message, deps.post)
}

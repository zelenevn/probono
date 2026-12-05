import { formatUsdc } from './usdc.ts'

const ensName = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$/

export type Party = { name: string; account: string }

export function pricesDocument(args: { model: string; units: bigint; maxOutputTokens: number }) {
  if (args.units <= 0n) throw new Error(`the price must be above zero, got ${args.units}`)
  return {
    models: {
      [args.model]: [{ max_output_tokens: args.maxOutputTokens, amount: args.units.toString() }],
    },
  }
}

function checkName(party: Party): Party {
  if (!ensName.test(party.name) || party.name.length > 80) {
    throw new Error(`${party.name} is not a name the shared schema accepts`)
  }
  return party
}

export function namesDocument(args: {
  lab: Party
  donor: Party
  provider: Party
  endpoint: string
}) {
  const [lab, donor, provider] = [args.lab, args.donor, args.provider].map(checkName) as [
    Party,
    Party,
    Party,
  ]
  return {
    block: 0,
    providers: {
      [lab.name]: { account: lab.account, status: 'active' },
      [donor.name]: { account: donor.account, status: 'active' },
      [provider.name]: { account: provider.account, status: 'active', endpoint: args.endpoint },
    },
  }
}

export function mandateDocument(args: { perGrantUnits: bigint; totalUnits: bigint }) {
  return {
    maxPerGrantUsdc: formatUsdc(args.perGrantUnits),
    maxSharePercent: 100,
    totalBudgetUsdc: formatUsdc(args.totalUnits),
  }
}

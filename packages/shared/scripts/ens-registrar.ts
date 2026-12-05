// Registrar for Probono's ENS namespace (T14, decision 0002).
//
//   npm run ens -- list <namespace>
//   npm run ens -- show <name>
//   npm run ens -- admit <namespace> <label> --account 0.0.x [--endpoint openai=https://…]
//                  [--models …] [--context …] [--status active|delisted]
//   npm run ens -- update <name> key=value …
//   npm run ens -- delist <name>
//   npm run ens -- remove <name> --yes
//
// Writes take --dry-run (simulate only) or --unsigned (print the transaction for a wallet).
// Without either, ENS_ADMIN_PRIVATE_KEY must be set in the repo-root .env.
import { parseArgs } from 'node:util'
import {
  BaseError,
  createWalletClient,
  fallback,
  getAddress,
  type Hex,
  http,
  isAddress,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'
import {
  agentKeys,
  createEnsReader,
  createSepoliaClient,
  EnsNameError,
  ens,
  namespaceName,
  PUBLIC_SEPOLIA_RPC,
  parseAgentName,
  type ResolvedAgent,
} from '../src/ens.ts'
import {
  consoleSnippet,
  diffRecords,
  type Plan,
  PlanError,
  parseAssignments,
  planAdmit,
  planDelist,
  planRemove,
  planUpdate,
} from './ens-plan.ts'

const MISSING_ROLE = '0x4b27a133'
const etherscanTx = (hash: string) => `https://sepolia.etherscan.io/tx/${hash}`

class UsageError extends Error {}

const rpcUrl = process.env.SEPOLIA_RPC_URL || PUBLIC_SEPOLIA_RPC
const client = createSepoliaClient(rpcUrl)
const reader = createEnsReader({ client })

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    account: { type: 'string' },
    endpoint: { type: 'string', multiple: true },
    models: { type: 'string' },
    context: { type: 'string' },
    status: { type: 'string' },
    yes: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    unsigned: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
})

function describe(agent: ResolvedAgent): string {
  const endpoint = agent.endpoint ?? '-'
  return `${agent.name}  account=${agent.account ?? '-'}  status=${agent.status}  endpoint=${endpoint}  models=${agent.models ?? '-'}`
}

async function list(namespace: string): Promise<void> {
  const result = await reader.resolveNamespace(namespace)
  const at =
    result.readAt === 'head' ? `head (block ${result.block} was pruned)` : `block ${result.block}`
  console.log(
    `${namespaceName(namespace)} ${ens.indexKey} at Sepolia ${at}: ${result.agents.length} agent(s)`,
  )
  for (const agent of result.agents) console.log(`  ${describe(agent)}`)
}

async function show(name: string): Promise<void> {
  const { label } = parseAgentName(name)
  const keys = label === null ? [ens.indexKey] : agentKeys
  const read = await reader.readRecords(name, keys)
  const at =
    read.readAt === 'head' ? `head (block ${read.block} was pruned)` : `block ${read.block}`
  console.log(`${read.name} at Sepolia ${at}`)
  for (const key of keys) console.log(`  ${key} = ${read.values[key] ?? '(not set)'}`)
  if (label !== null) {
    const agent = await reader.resolveAgent(read.name, { blockNumber: read.block })
    console.log(
      `  -> account=${agent.account ?? 'null'} status=${agent.status} endpoint=${agent.endpoint ?? 'null'}`,
    )
  }
  console.log(
    `  resolver (looked up, not configured): ${await client.getEnsResolver({ name: read.name })}`,
  )
}

type Mode = 'send' | 'dry-run' | 'unsigned'

function signer(mode: Mode): { from: `0x${string}`; key: Hex | null } {
  const keyText = process.env.ENS_ADMIN_PRIVATE_KEY?.trim()
  if (keyText) {
    const key = (keyText.startsWith('0x') ? keyText : `0x${keyText}`) as Hex
    return { from: privateKeyToAccount(key).address, key }
  }
  if (mode === 'send') {
    throw new UsageError(
      'ENS_ADMIN_PRIVATE_KEY is not set: refusing to write. Use --dry-run or --unsigned, or put the operator key in the repo-root .env',
    )
  }
  const address = process.env.ENS_ADMIN_ADDRESS?.trim() || ens.operator
  if (!isAddress(address)) throw new UsageError(`ENS_ADMIN_ADDRESS is not an address: ${address}`)
  return { from: getAddress(address), key: null }
}

type State = {
  index: string | null
  records: Record<string, string | null>
  flat: Record<string, string | null>
}

/** The agent's records and its namespace's index, at one block. */
async function readState(name: string, blockNumber?: bigint): Promise<State & { block: bigint }> {
  const { namespace } = parseAgentName(name)
  const ns = namespaceName(namespace)
  const block = blockNumber ?? (await reader.blockNumber())
  const [agent, index] = await Promise.all([
    reader.readRecords(name, agentKeys, { blockNumber: block }),
    reader.readRecords(ns, [ens.indexKey], { blockNumber: block }),
  ])
  const indexValue = index.values[ens.indexKey] ?? null
  const flat: Record<string, string | null> = { [`${ns}|${ens.indexKey}`]: indexValue }
  for (const key of agentKeys) flat[`${agent.name}|${key}`] = agent.values[key] ?? null
  return { block, index: indexValue, records: agent.values, flat }
}

function printPlan(plan: Plan): void {
  console.log(`Plan: ${plan.summary}`)
  for (const write of plan.writes) {
    console.log(`  setText(${write.name}, ${write.key}, ${JSON.stringify(write.value)})`)
  }
  if (plan.index) {
    console.log(
      `  ${ens.indexKey}: [${plan.index.before.join(', ')}] -> [${plan.index.after.join(', ')}]`,
    )
  }
}

/** Error text plus any revert data found along the cause chain. */
function revertReason(error: unknown): string {
  const parts: string[] = []
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const data = (e as { data?: unknown }).data
    if (typeof data === 'string') parts.push(data)
    else if (data && typeof data === 'object' && 'data' in data) parts.push(String(data.data))
    parts.push(e instanceof BaseError ? `${e.details ?? ''} ${e.message}` : e.message)
  }
  if (parts.join(' ').includes(MISSING_ROLE)) {
    return `missing role (${MISSING_ROLE}): the sender is not an operator on this resolver`
  }
  return error instanceof BaseError ? error.shortMessage : String(error)
}

async function write(mode: Mode, name: string, build: (state: State) => Plan): Promise<void> {
  const { from, key } = signer(mode)
  const parsed = parseAgentName(name)
  const ns = namespaceName(parsed.namespace)

  // The resolver in use right now, found through the Universal Resolver; never stored.
  const [resolver, nsResolver] = await Promise.all([
    client.getEnsResolver({ name: parsed.name }),
    client.getEnsResolver({ name: ns }),
  ])
  if (getAddress(resolver) !== getAddress(nsResolver)) {
    throw new Error(
      `${parsed.name} resolves through ${resolver} but ${ns} through ${nsResolver}; one multicall cannot write both`,
    )
  }

  // Re-read the index right before building, so a concurrent edit is not clobbered.
  const before = await readState(parsed.name)
  const plan = build(before)
  printPlan(plan)
  console.log(`Resolver ${resolver}, from ${from}, state read at block ${before.block}`)
  if (getAddress(from) !== getAddress(ens.operator)) {
    console.warn(`Warning: ${from} is not the configured operator ${ens.operator}`)
  }

  let gas: bigint
  try {
    await client.call({ account: from, to: resolver, data: plan.data })
    gas = (await client.estimateGas({ account: from, to: resolver, data: plan.data })) * 2n
  } catch (error) {
    throw new Error(`simulation from ${from} failed: ${revertReason(error)}`)
  }
  console.log(`Simulation from ${from}: ok. Gas limit ${gas} (2x estimate)`)

  if (mode === 'dry-run') {
    console.log('Dry run: nothing sent.')
    return
  }
  if (mode === 'unsigned') {
    const tx = { from, to: resolver, data: plan.data, gas }
    console.log('\nUnsigned transaction:')
    console.log(JSON.stringify({ chainId: ens.chainId, ...tx, gas: gas.toString() }, null, 2))
    console.log('\nBrowser console:')
    console.log(consoleSnippet(tx))
    return
  }

  if (!key) throw new UsageError('no key')
  const wallet = createWalletClient({
    account: privateKeyToAccount(key),
    chain: sepolia,
    transport: fallback([http(rpcUrl), http(PUBLIC_SEPOLIA_RPC)]),
  })
  const hash = await wallet.sendTransaction({ to: resolver, data: plan.data, gas })
  console.log(`Sent ${etherscanTx(hash)}`)
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success')
    throw new Error(`transaction reverted in block ${receipt.blockNumber}: ${etherscanTx(hash)}`)
  console.log(`Mined in block ${receipt.blockNumber}, gas used ${receipt.gasUsed}`)

  const after = await readState(parsed.name, receipt.blockNumber)
  const changes = diffRecords(before.flat, after.flat)
  console.log(`Read back at block ${receipt.blockNumber}: ${changes.length} change(s)`)
  for (const c of changes) {
    console.log(`  ${c.name} ${c.key}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)}`)
  }
  const expected = new Map(plan.writes.map((w) => [`${w.name}|${w.key}`, w.value || null]))
  const mismatched = [...expected].filter(([id, value]) => (after.flat[id] || null) !== value)
  if (mismatched.length > 0) {
    throw new Error(
      `read-back differs from the plan for ${mismatched.map(([id]) => id).join(', ')}`,
    )
  }
  console.log(etherscanTx(hash))
}

function mode(): Mode {
  if (flags['dry-run'] && flags.unsigned)
    throw new UsageError('use --dry-run or --unsigned, not both')
  return flags['dry-run'] ? 'dry-run' : flags.unsigned ? 'unsigned' : 'send'
}

function arg(index: number, what: string): string {
  const value = positionals[index]
  if (!value) throw new UsageError(`missing ${what}`)
  return value
}

const usage = `Usage:
  npm run ens -- list <namespace>
  npm run ens -- show <name>
  npm run ens -- admit <namespace> <label> --account 0.0.x [--endpoint <protocol>=<url>]… [--models …] [--context …] [--status active|delisted]
  npm run ens -- update <name> <key>=<value>…      keys: ${agentKeys.join(', ')}
  npm run ens -- delist <name>
  npm run ens -- remove <name> --yes
Write commands take --dry-run (simulate only) or --unsigned (print the transaction to sign in a wallet).
Namespaces: ${ens.namespaces.join(', ')}`

async function main(): Promise<void> {
  const command = positionals[0]
  if (flags.help || !command) {
    console.log(usage)
    return
  }
  switch (command) {
    case 'list':
      return list(arg(1, 'namespace'))
    case 'show':
      return show(arg(1, 'name'))
    case 'admit': {
      const namespace = arg(1, 'namespace')
      const label = arg(2, 'label')
      if (!flags.account) throw new UsageError('admit needs --account 0.0.x')
      const input = {
        namespace,
        label,
        account: flags.account,
        endpoints: parseAssignments(flags.endpoint ?? []),
        ...(flags.status ? { status: flags.status } : {}),
        ...(flags.models ? { models: flags.models } : {}),
        ...(flags.context ? { context: flags.context } : {}),
      }
      // Validate before any network call.
      planAdmit({ ...input, currentIndex: null })
      return write(mode(), `${label}.${namespaceName(namespace)}`, (state) =>
        planAdmit({ ...input, currentIndex: state.index }),
      )
    }
    case 'update': {
      const name = arg(1, 'name')
      const set = parseAssignments(positionals.slice(2))
      planUpdate(name, set)
      return write(mode(), name, () => planUpdate(name, set))
    }
    case 'delist': {
      const name = arg(1, 'name')
      planDelist(name)
      return write(mode(), name, () => planDelist(name))
    }
    case 'remove': {
      const name = arg(1, 'name')
      const m = mode()
      if (m === 'send' && !flags.yes) {
        throw new UsageError(
          `remove clears every record of ${name} and drops it from ${ens.indexKey}; add --yes to confirm`,
        )
      }
      return write(m, name, (state) => planRemove(name, state.records, state.index))
    }
    default:
      throw new UsageError(`unknown command ${command}\n${usage}`)
  }
}

try {
  await main()
} catch (error) {
  const known =
    error instanceof UsageError || error instanceof PlanError || error instanceof EnsNameError
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
  if (!known && error instanceof Error && error.cause) console.error(error.cause)
  process.exitCode = 1
}

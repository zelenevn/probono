// T03: read ENS text records on Sepolia through the Universal Resolver.
// No resolver or registry address appears here: viem's sepolia chain carries the
// Universal Resolver, which finds the resolver the name uses now.
//
//   npm run read -- test.providers.probono.eth hedera.account status agent-context
//   SEPOLIA_RPC_URL=https://… npm run read -- <name> <key>…
import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'

const [name = 'test.providers.probono.eth', ...keys] = process.argv.slice(2)
const recordKeys = keys.length ? keys : ['hedera.account', 'status', 'agent-context']

const client = createPublicClient({
  chain: sepolia,
  transport: http(process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'),
})

const blockNumber = await client.getBlockNumber()
console.log(`${name} at Sepolia block ${blockNumber}`)
for (const key of recordKeys) {
  const value = await client.getEnsText({ name, key, blockNumber })
  console.log(`  ${key} = ${value ?? '(not set)'}`)
}
console.log(`  resolver (looked up, not configured): ${await client.getEnsResolver({ name, blockNumber })}`)

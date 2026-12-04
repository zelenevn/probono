import { Interface } from 'ethers'
import { ids, mirrorCall, mirrorGet, referenceRate, referenceUsdcPerHbarMicro } from './saucerswap.ts'

const factory = new Interface([
  'function pairCreateFee() view returns (uint256)',
  'function mintFee() view returns (uint256)',
])

async function readFee(contract: string, name: 'pairCreateFee' | 'mintFee'): Promise<bigint> {
  const result = await mirrorCall(contract, factory.encodeFunctionData(name))
  return BigInt(factory.decodeFunctionResult(name, result)[0])
}

const { current_rate: rate } = await referenceRate()
const tinybarOf = (tinycent: bigint) => (tinycent * BigInt(rate.hbar_equivalent)) / BigInt(rate.cent_equivalent)
const v1Fee = await readFee(ids.v1Factory, 'pairCreateFee')
const v2Fee = await readFee(ids.v2Factory, 'mintFee')

console.log(`exchange rate ${rate.cent_equivalent} cents per ${rate.hbar_equivalent} HBAR, expires ${rate.expiration_time}`)
console.log(`reference ${referenceUsdcPerHbarMicro(rate)} micro-USDC per HBAR`)
console.log(`v1 pairCreateFee ${v1Fee} tinycent = ${tinybarOf(v1Fee)} tinybar`)
console.log(`v2 mintFee ${v2Fee} tinycent = ${tinybarOf(v2Fee)} tinybar`)

const operator = process.env.HEDERA_OPERATOR_ID
if (operator) {
  type Account = { balance: { balance: number; tokens: { token_id: string; balance: number }[] } }
  const account = await mirrorGet<Account>(`/api/v1/accounts/${operator}`)
  const usdc = account.balance.tokens.find((token) => token.token_id === ids.usdc)?.balance ?? 0
  console.log(`operator ${operator}: ${account.balance.balance} tinybar, ${usdc} micro-USDC`)
}

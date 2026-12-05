import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  AccountAllowanceApproveTransaction,
  AccountId,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrivateKey,
  TokenId,
} from '@hiero-ledger/sdk'
import { config, toMirrorTxId } from '@probono/shared'
import {
  evmAddressOf,
  formatHbar,
  formatUsdc,
  loadJob,
  loadPayerAccount,
  plannedCalls,
  quoteHbarIn,
  usdcUnits,
} from '@probono/tools'
import { Interface } from 'ethers'
import { recorded, settlePending, usdcSent } from './journal.ts'
import {
  afterTrade,
  hbarAtRate,
  hbarToMatch,
  lessSlippage,
  microUsdcPerHbar,
  poolDeviationBps,
  type Rate,
  type Reserves,
  rateMicroUsdcPerHbar,
  type Trade,
  tradeToRate,
  withdrawnShare,
} from './pool-math.ts'
import {
  demoRoot,
  type Env,
  getJson,
  mirrorUrl,
  need,
  stackEnv,
  stackRoot,
  stateDir,
} from './stack.ts'

export const poolIds = {
  router: '0.0.19264',
  whbar: '0.0.15058',
  pair: '0.0.11735415',
  pairEvm: '0xf25a66c45c9bc839127ef51fb157180afccde45f',
  lpToken: '0.0.11735416',
  usdc: config.usdc.tokenId,
} as const

export const poolTransfersFile = join(stateDir, 'pool-transfers.json')
export const POOL_USDC_LIMIT = 10_000_000n
export const RUN_MAX_DEVIATION_BPS = 300n
export const RESIZE_MAX_DEVIATION_BPS = 100n
const SLIPPAGE_BPS = 100
const DEADLINE_SECONDS = 120

const abi = new Interface([
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function totalSupply() view returns (uint256)',
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function removeLiquidityETH(address token, uint liquidity, uint amountTokenMin, uint amountETHMin, address to, uint deadline) returns (uint amountToken, uint amountETH)',
  'function addLiquidityETH(address token, uint amountTokenDesired, uint amountTokenMin, uint amountETHMin, address to, uint deadline) payable returns (uint amountToken, uint amountETH, uint liquidity)',
  'function swapExactETHForTokens(uint amountOutMin, address[] path, address to, uint deadline) payable returns (uint[] amounts)',
  'function swapExactTokensForETH(uint amountIn, uint amountOutMin, address[] path, address to, uint deadline) returns (uint[] amounts)',
])

async function contractView<T extends unknown[]>(
  to: string,
  name: string,
  args: readonly unknown[] = [],
): Promise<T> {
  const response = await fetch(`${mirrorUrl}/api/v1/contracts/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      block: 'latest',
      data: abi.encodeFunctionData(name, args),
      to,
      estimate: false,
    }),
    signal: AbortSignal.timeout(15_000),
  })
  const body = (await response.json()) as { result?: string }
  if (!response.ok || typeof body.result !== 'string')
    throw new Error(`contracts/call ${name} answered ${response.status}`)
  return abi.decodeFunctionResult(name, body.result) as unknown as T
}

export type PoolState = Reserves & { lpSupply: bigint }

export async function readPool(): Promise<PoolState> {
  const [token0] = await contractView<[string]>(poolIds.pairEvm, 'token0')
  const [reserve0, reserve1] = await contractView<[bigint, bigint]>(poolIds.pairEvm, 'getReserves')
  const [lpSupply] = await contractView<[bigint]>(poolIds.pairEvm, 'totalSupply')
  const usdcFirst = BigInt(token0) === BigInt(evmAddressOf(poolIds.usdc))
  return {
    usdc: usdcFirst ? reserve0 : reserve1,
    tinybar: usdcFirst ? reserve1 : reserve0,
    lpSupply,
  }
}

type MirrorRate = { cent_equivalent: number; hbar_equivalent: number; expiration_time: number }

export type Rates = { current: Rate; next: Rate; nextFrom: number }

export async function readRates(): Promise<Rates> {
  const body = await getJson<{ current_rate: MirrorRate; next_rate: MirrorRate }>(
    `${mirrorUrl}/api/v1/network/exchangerate`,
  )
  const of = (rate: MirrorRate): Rate => ({
    centEquivalent: rate.cent_equivalent,
    hbarEquivalent: rate.hbar_equivalent,
  })
  return {
    current: of(body.current_rate),
    next: of(body.next_rate),
    nextFrom: body.current_rate.expiration_time,
  }
}

async function routerOut(amountIn: bigint, path: readonly string[]): Promise<bigint> {
  const [amounts] = await contractView<[bigint[]]>(evmAddressOf(poolIds.router), 'getAmountsOut', [
    amountIn,
    path,
  ])
  const out = amounts.at(-1)
  if (out === undefined) throw new Error('the router quoted no amounts')
  return out
}

const usdcFirstPath = () => [evmAddressOf(poolIds.usdc), evmAddressOf(poolIds.whbar)]
const hbarFirstPath = () => [evmAddressOf(poolIds.whbar), evmAddressOf(poolIds.usdc)]

export async function demoBudget(): Promise<bigint> {
  const job = await loadJob(demoRoot)
  const prices = JSON.parse(await readFile(join(stackRoot, '.state', 'prices.json'), 'utf8')) as {
    models: Record<string, { amount: string }[]>
  }
  const tier = prices.models[job.settings.model]?.[0]
  if (!tier)
    throw new Error(`deploy/local/.state/prices.json has no price for ${job.settings.model}`)
  return BigInt(plannedCalls(job)) * BigInt(tier.amount)
}

export type PoolStatus = {
  reserves: { hbar: string; usdc: string }
  lpSupply: string
  poolMicroUsdcPerHbar: string
  rate: { centEquivalent: number; hbarEquivalent: number; microUsdcPerHbar: string }
  nextRate: { microUsdcPerHbar: string; from: string }
  deviationBps: number
  poolAboveRate: boolean
  budget: {
    usdc: string
    hbarFromPool: string | null
    hbarAtRate: string
    costAboveRateBps: number | null
  }
}

export async function poolStatus(): Promise<PoolStatus> {
  const [pool, rates, budget] = await Promise.all([readPool(), readRates(), demoBudget()])
  const price = microUsdcPerHbar(pool)
  const reference = rateMicroUsdcPerHbar(rates.current)
  const fromPool = await quoteHbarIn(budget).catch(() => null)
  const atRate = hbarAtRate(budget, rates.current)
  return {
    reserves: { hbar: formatHbar(pool.tinybar), usdc: formatUsdc(pool.usdc) },
    lpSupply: pool.lpSupply.toString(),
    poolMicroUsdcPerHbar: price.toString(),
    rate: { ...rates.current, microUsdcPerHbar: reference.toString() },
    nextRate: {
      microUsdcPerHbar: rateMicroUsdcPerHbar(rates.next).toString(),
      from: new Date(rates.nextFrom * 1000).toISOString(),
    },
    deviationBps: Number(poolDeviationBps(pool, rates.current)),
    poolAboveRate: price > reference,
    budget: {
      usdc: formatUsdc(budget),
      hbarFromPool: fromPool === null ? null : formatHbar(fromPool),
      hbarAtRate: formatHbar(atRate),
      costAboveRateBps: fromPool === null ? null : Number(((fromPool - atRate) * 10_000n) / atRate),
    },
  }
}

type Operator = { accountId: string; evm: string; client: Client }

async function operatorOf(env: Env): Promise<Operator> {
  const account = await loadPayerAccount({
    AGENT_ACCOUNT_ID: need(env, 'HEDERA_OPERATOR_ID'),
    AGENT_ACCOUNT_KEY: need(env, 'HEDERA_OPERATOR_KEY'),
  })
  const key = PrivateKey.fromStringDer(account.privateKey.toStringDer())
  const client = Client.forTestnet().setOperator(account.accountId, key)
  const answer = await getJson<{ evm_address?: string }>(
    `${mirrorUrl}/api/v1/accounts/${account.accountId}`,
  )
  if (!answer.evm_address) throw new Error('the operator has no EVM address on the Mirror Node')
  return { accountId: account.accountId, evm: answer.evm_address, client }
}

async function holdings(accountId: string): Promise<{ tinybar: bigint; usdc: bigint; lp: bigint }> {
  const answer = await getJson<{
    balance: { balance: number; tokens: { token_id: string; balance: number }[] }
  }>(`${mirrorUrl}/api/v1/accounts/${accountId}`)
  const token = (id: string) =>
    BigInt(answer.balance.tokens.find((entry) => entry.token_id === id)?.balance ?? 0)
  return {
    tinybar: BigInt(answer.balance.balance),
    usdc: token(poolIds.usdc),
    lp: token(poolIds.lpToken),
  }
}

async function approve(operator: Operator, token: string, amount: bigint): Promise<string> {
  const response = await new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(
      TokenId.fromString(token),
      AccountId.fromString(operator.accountId),
      AccountId.fromString(poolIds.router),
      Number(amount),
    )
    .execute(operator.client)
  await response.getReceipt(operator.client)
  return toMirrorTxId(response.transactionId.toString())
}

type Step = {
  purpose: string
  usdcIn: bigint
  tinybarIn: bigint
  call: string
  gas: number
}

export type StepOutcome = {
  purpose: string
  transactionId: string
  result: string
  allowance?: string
}

async function routerCall(operator: Operator, step: Step): Promise<StepOutcome> {
  const frozen = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(poolIds.router))
    .setGas(step.gas)
    .setPayableAmount(Hbar.fromTinybars(step.tinybarIn.toString()))
    .setFunctionParameters(Buffer.from(step.call.slice(2), 'hex'))
    .setTransactionMemo(`probono demo: pool ${step.purpose}`)
    .freezeWith(operator.client)
  const sdkId = frozen.transactionId
  if (!sdkId) throw new Error('the frozen pool transaction has no ID')
  const transactionId = toMirrorTxId(sdkId.toString())
  const { result } = await recorded(
    poolTransfersFile,
    {
      transactionId,
      purpose: step.purpose,
      from: operator.accountId,
      to: poolIds.pair,
      usdcUnits: step.usdcIn.toString(),
      tinybar: step.tinybarIn.toString(),
    },
    async () => {
      const response = await frozen.execute(operator.client)
      await response.getReceiptQuery().setValidateStatus(false).execute(operator.client)
    },
  )
  process.stdout.write(`${step.purpose}: ${transactionId} ${result}\n`)
  if (result !== 'SUCCESS') throw new Error(`${step.purpose} ${transactionId} ended ${result}`)
  await new Promise((done) => setTimeout(done, 4_000))
  return { purpose: step.purpose, transactionId, result }
}

async function withinLimit(usdcIn: bigint): Promise<void> {
  const sent = usdcSent(await settlePending(poolTransfersFile))
  if (sent + usdcIn > POOL_USDC_LIMIT) {
    throw new Error(
      `the operator has put ${formatUsdc(sent)} USDC into the pool for this task; ${formatUsdc(usdcIn)} more would pass the ${formatUsdc(POOL_USDC_LIMIT)} USDC limit`,
    )
  }
}

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS)

async function trade(operator: Operator, planned: Trade, purpose: string): Promise<StepOutcome> {
  if (planned.direction === 'none') throw new Error('no trade to make')
  const path = planned.direction === 'usdc_in' ? usdcFirstPath() : hbarFirstPath()
  const quoted = await routerOut(planned.amountIn, path)
  if (quoted !== planned.amountOut) {
    throw new Error(
      `the router quotes ${quoted} for the ${purpose}, the plan computed ${planned.amountOut}; the pool moved, not trading`,
    )
  }
  const minOut = lessSlippage(planned.amountOut, SLIPPAGE_BPS)
  if (planned.direction === 'usdc_in') {
    await withinLimit(planned.amountIn)
    const held = await holdings(operator.accountId)
    if (held.usdc < planned.amountIn) throw new Error('the operator holds too little USDC')
    const allowance = await approve(operator, poolIds.usdc, planned.amountIn)
    const outcome = await routerCall(operator, {
      purpose,
      usdcIn: planned.amountIn,
      tinybarIn: 0n,
      gas: 1_200_000,
      call: abi.encodeFunctionData('swapExactTokensForETH', [
        planned.amountIn,
        minOut,
        path,
        operator.evm,
        deadline(),
      ]),
    })
    return { ...outcome, allowance }
  }
  return routerCall(operator, {
    purpose,
    usdcIn: 0n,
    tinybarIn: planned.amountIn,
    gas: 1_200_000,
    call: abi.encodeFunctionData('swapExactETHForTokens', [minOut, path, operator.evm, deadline()]),
  })
}

export type Rebalanced = {
  before: PoolStatus
  plan: { direction: Trade['direction']; amountIn: string; amountOut: string }
  steps: StepOutcome[]
  after: PoolStatus | null
}

function described(planned: Trade) {
  const usdcIn = planned.direction === 'usdc_in'
  const hbarIn = planned.direction === 'hbar_in'
  return {
    direction: planned.direction,
    amountIn: usdcIn
      ? `${formatUsdc(planned.amountIn)} USDC`
      : hbarIn
        ? `${formatHbar(planned.amountIn)} HBAR`
        : '0',
    amountOut: usdcIn
      ? `${formatHbar(planned.amountOut)} HBAR`
      : hbarIn
        ? `${formatUsdc(planned.amountOut)} USDC`
        : '0',
  }
}

export async function planRebalance(): Promise<{ status: PoolStatus; planned: Trade }> {
  const [pool, rates] = await Promise.all([readPool(), readRates()])
  return { status: await poolStatus(), planned: tradeToRate(pool, rates.current) }
}

export async function rebalance(env: Env, confirm: boolean): Promise<Rebalanced> {
  const { status, planned } = await planRebalance()
  if (planned.direction === 'usdc_in') {
    const sent = usdcSent(await settlePending(poolTransfersFile))
    if (sent + planned.amountIn > POOL_USDC_LIMIT) {
      throw new Error(
        `rebalancing needs ${formatUsdc(planned.amountIn)} USDC from the operator; with ${formatUsdc(sent)} already put in, that passes the ${formatUsdc(POOL_USDC_LIMIT)} USDC limit`,
      )
    }
  }
  if (!confirm || planned.direction === 'none')
    return { before: status, plan: described(planned), steps: [], after: null }
  const operator = await operatorOf(env)
  try {
    const step = await trade(operator, planned, 'rebalance')
    return { before: status, plan: described(planned), steps: [step], after: await poolStatus() }
  } finally {
    operator.client.close()
  }
}

export async function resize(env: Env, targetUsdc: bigint, confirm: boolean) {
  const before = await poolStatus()
  const operator = await operatorOf(env)
  const steps: StepOutcome[] = []
  try {
    const held = await holdings(operator.accountId)
    const pool = await readPool()
    const share = withdrawnShare(pool, held.lp, pool.lpSupply)
    process.stdout.write(
      `${JSON.stringify(
        {
          before,
          operator: {
            lp: held.lp.toString(),
            hbar: formatHbar(held.tinybar),
            usdc: formatUsdc(held.usdc),
          },
          withdraw: { hbar: formatHbar(share.tinybar), usdc: formatUsdc(share.usdc) },
          target: { usdc: formatUsdc(targetUsdc) },
        },
        null,
        2,
      )}\n`,
    )
    if (!confirm) {
      process.stdout.write('plan only; run again with --confirm to resize\n')
      return { before, steps, after: null }
    }
    if (held.lp > 0n) {
      const allowance = await approve(operator, poolIds.lpToken, held.lp)
      const step = await routerCall(operator, {
        purpose: 'withdraw liquidity',
        usdcIn: 0n,
        tinybarIn: 0n,
        gas: 3_000_000,
        call: abi.encodeFunctionData('removeLiquidityETH', [
          evmAddressOf(poolIds.usdc),
          held.lp,
          lessSlippage(share.usdc, SLIPPAGE_BPS),
          lessSlippage(share.tinybar, SLIPPAGE_BPS),
          operator.evm,
          deadline(),
        ]),
      })
      steps.push({ ...step, allowance })
    }
    const rates = await readRates()
    let remnant = await readPool()
    process.stdout.write(
      `left in the pool: ${formatHbar(remnant.tinybar)} HBAR, ${formatUsdc(remnant.usdc)} USDC, ${poolDeviationBps(remnant, rates.current)} bps from the rate\n`,
    )
    if (poolDeviationBps(remnant, rates.current) > RESIZE_MAX_DEVIATION_BPS) {
      steps.push(await trade(operator, tradeToRate(remnant, rates.current), 'price the remnant'))
      remnant = await readPool()
    }
    const usdcIn = targetUsdc > remnant.usdc ? targetUsdc - remnant.usdc : 0n
    if (usdcIn > 0n) {
      await withinLimit(usdcIn)
      const tinybarIn = hbarToMatch(remnant, usdcIn)
      const allowance = await approve(operator, poolIds.usdc, usdcIn)
      const step = await routerCall(operator, {
        purpose: 'add liquidity',
        usdcIn,
        tinybarIn,
        gas: 3_000_000,
        call: abi.encodeFunctionData('addLiquidityETH', [
          evmAddressOf(poolIds.usdc),
          usdcIn,
          lessSlippage(usdcIn, SLIPPAGE_BPS),
          lessSlippage(tinybarIn, SLIPPAGE_BPS),
          operator.evm,
          deadline(),
        ]),
      })
      steps.push({ ...step, allowance })
    }
    const sized = await readPool()
    const fresh = await readRates()
    if (poolDeviationBps(sized, fresh.current) > 0n) {
      const planned = tradeToRate(sized, fresh.current)
      if (planned.direction !== 'none') {
        const landed = afterTrade(sized, planned)
        if (poolDeviationBps(landed, fresh.current) < poolDeviationBps(sized, fresh.current))
          steps.push(await trade(operator, planned, 'rebalance'))
      }
    }
  } finally {
    operator.client.close()
  }
  return { before, steps, after: await poolStatus() }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { confirm: { type: 'boolean' }, usdc: { type: 'string', default: '1.5' } },
  })
  const command = positionals[0] ?? 'status'
  const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
  if (command === 'status') {
    print(await poolStatus())
  } else if (command === 'rebalance') {
    const outcome = await rebalance(await stackEnv(), values.confirm === true)
    print(outcome)
    if (values.confirm !== true && outcome.plan.direction !== 'none')
      process.stdout.write('plan only; run again with --confirm to trade\n')
  } else if (command === 'resize') {
    const target = usdcUnits(values.usdc ?? '')
    if (target === null || target <= 0n || target > 3_000_000n)
      throw new Error('--usdc must be a USDC amount above 0 and at most 3')
    print(await resize(await stackEnv(), target, values.confirm === true))
  } else {
    throw new Error(
      'usage: npm run pool -- status | rebalance [--confirm] | resize [--usdc 1.5] [--confirm]',
    )
  }
}

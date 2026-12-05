import { parseArgs } from 'node:util'
import { startTestProvider } from './test-provider.ts'

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8090' },
    units: { type: 'string', default: '10000' },
  },
})
const payTo = process.env.PROVIDER_ACCOUNT_ID
if (!payTo || payTo.includes('xxxxx')) {
  process.stderr.write('PROVIDER_ACCOUNT_ID is not set\n')
  process.exit(1)
}
const provider = await startTestProvider({
  payTo,
  amount: BigInt(values.units),
  port: Number(values.port),
  log: (line) => process.stdout.write(`${line}\n`),
})
process.stdout.write(
  `test provider at ${provider.url}, ${values.units} units of USDC to ${payTo}\n`,
)

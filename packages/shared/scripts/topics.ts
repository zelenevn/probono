import type { Config } from '../src/config.ts'

export type TopicName = keyof Config['topics']

const topicNames: TopicName[] = ['requests', 'receipts']

function assertTestnet(config: Config, env: Record<string, string | undefined>): void {
  if (config.network !== 'testnet') {
    throw new Error(
      `Refusing to run: config network is "${config.network}", only testnet is allowed`,
    )
  }
  if (env.HEDERA_NETWORK && env.HEDERA_NETWORK !== 'testnet') {
    throw new Error(
      `Refusing to run: HEDERA_NETWORK is "${env.HEDERA_NETWORK}", only testnet is allowed`,
    )
  }
  const mirror = env.HEDERA_MIRROR_URL?.replace(/\/+$/, '')
  if (mirror && mirror !== config.mirrorNodeUrl) {
    throw new Error(
      `Refusing to run: HEDERA_MIRROR_URL must be the testnet ${config.mirrorNodeUrl}`,
    )
  }
}

export function topicsToCreate(
  config: Config,
  env: Record<string, string | undefined>,
): TopicName[] {
  assertTestnet(config, env)
  return topicNames.filter((name) => config.topics[name].id === '')
}

import type { Config } from '../src/config.ts'
import { fetchMirror, type MirrorRequestOptions } from '../src/mirror.ts'

export type MirrorTopic = { memo: string; admin_key: unknown; submit_key: unknown }

export type MirrorTopicOptions = MirrorRequestOptions & { attempts?: number; retryDelayMs?: number }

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

export async function fetchMirrorTopic(
  mirrorUrl: string,
  topicId: string,
  options: MirrorTopicOptions = {},
): Promise<MirrorTopic> {
  const { attempts = 20, retryDelayMs = 1500, ...request } = options
  for (let attempt = 0; attempt < attempts; attempt++) {
    const response = await fetchMirror(`${mirrorUrl}/api/v1/topics/${topicId}`, request)
    if (response.ok) return (await response.json()) as MirrorTopic
    if (response.status !== 404) throw new Error(`Mirror Node returned ${response.status}`)
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
  }
  throw new Error(`topic ${topicId} did not appear on the Mirror Node`)
}

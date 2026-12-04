import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Client, TopicCreateTransaction } from '@hiero-ledger/sdk'
import type { Config } from '../src/config.ts'
import { renderModule } from './codegen.ts'
import { operatorClient } from './operator.ts'
import { topicsToCreate } from './topics.ts'

const root = join(import.meta.dirname, '..')
const configPath = join(root, 'config/probono.json')

type MirrorTopic = { memo: string; admin_key: unknown; submit_key: unknown }

function readConfig(): Config {
  return JSON.parse(readFileSync(configPath, 'utf8')) as Config
}

function saveConfig(next: Config): void {
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`)
  writeFileSync(join(root, 'src/generated.ts'), renderModule(root))
}

async function createTopic(client: Client, memo: string): Promise<string> {
  const response = await new TopicCreateTransaction().setTopicMemo(memo).execute(client)
  const receipt = await response.getReceipt(client)
  if (!receipt.topicId) throw new Error(`no topic id in the receipt for ${memo}`)
  return receipt.topicId.toString()
}

async function mirrorTopic(mirrorUrl: string, topicId: string): Promise<MirrorTopic> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await fetch(`${mirrorUrl}/api/v1/topics/${topicId}`)
    if (response.ok) return (await response.json()) as MirrorTopic
    if (response.status !== 404) throw new Error(`Mirror Node returned ${response.status}`)
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  throw new Error(`topic ${topicId} did not appear on the Mirror Node`)
}

async function verifyOpenAndImmutable(mirrorUrl: string, topicId: string, memo: string) {
  const topic = await mirrorTopic(mirrorUrl, topicId)
  if (topic.memo !== memo || topic.admin_key !== null || topic.submit_key !== null) {
    throw new Error(
      `topic ${topicId} on the Mirror Node is not as created: ${JSON.stringify(topic)}`,
    )
  }
}

async function main(): Promise<void> {
  const missing = topicsToCreate(readConfig(), process.env)
  if (missing.length === 0) {
    const { topics } = readConfig()
    console.log(
      `Nothing to do: config already holds ${topics.requests.id} and ${topics.receipts.id}`,
    )
    return
  }
  const { client, operatorId } = await operatorClient()
  try {
    for (const name of missing) {
      const current = readConfig()
      const memo = current.topics[name].memo
      const id = await createTopic(client, memo)
      saveConfig({ ...current, topics: { ...current.topics, [name]: { id, memo } } })
      await verifyOpenAndImmutable(current.mirrorNodeUrl, id, memo)
      console.log(
        `${name}: ${id} (memo ${memo}, no admin key, no submit key, paid by ${operatorId})`,
      )
      console.log(`  https://hashscan.io/testnet/topic/${id}`)
    }
  } finally {
    client.close()
  }
}

await main()

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Client, TopicCreateTransaction } from '@hiero-ledger/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { operatorClient } from '../../scripts/operator.ts'
import { canonicalize } from '../../src/canonical.ts'
import { config } from '../../src/config.ts'
import { type Message, messageTypes } from '../../src/generated.ts'
import { type PostResult, postMessage } from '../../src/hedera.ts'
import { readTopic, type TopicRead } from '../../src/mirror.ts'
import { loadFixtures, packageRoot } from '../support/fixtures.ts'

const oneOfEachType = messageTypes.map((type) => {
  const fixture = loadFixtures().find((f) => f.type === type && f.expected === 'ok')
  if (!fixture) throw new Error(`no valid fixture for ${type}`)
  return fixture.value as Message
})

let client: Client
let operatorId: string
let scratchTopic: string
const posted: PostResult[] = []

async function createScratchTopic(): Promise<string> {
  const memo = `probono:scratch:${Math.floor(Date.now() / 1000)}`
  const response = await new TopicCreateTransaction().setTopicMemo(memo).execute(client)
  const receipt = await response.getReceipt(client)
  return String(receipt.topicId)
}

async function readUntil(count: number): Promise<TopicRead> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const result = await readTopic({ topicId: scratchTopic })
    if (result.messages.length + result.rejected.length >= count) return result
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw new Error(`the Mirror Node did not return ${count} messages in time`)
}

beforeAll(async () => {
  ;({ client, operatorId } = await operatorClient())
  scratchTopic = await createScratchTopic()
  for (const message of oneOfEachType) posted.push(await postMessage(client, scratchTopic, message))
})

afterAll(() => client?.close())

describe(`round trip through a scratch topic on ${config.network}`, () => {
  it('reads back every posted message, typed, in order, from the operator', async () => {
    const result = await readUntil(oneOfEachType.length)
    expect(result.rejected).toEqual([])
    expect(result.messages.map((m) => m.message)).toEqual(oneOfEachType)
    expect(result.messages.map((m) => m.sequenceNumber)).toEqual(
      posted.map((p) => p.sequenceNumber),
    )
    for (const m of result.messages) expect(m.payer).toBe(operatorId)

    mkdirSync(join(packageRoot, '.network'), { recursive: true })
    writeFileSync(
      join(packageRoot, '.network/scratch.json'),
      `${JSON.stringify(
        {
          topicId: scratchTopic,
          messages: result.messages.map((m) => ({
            sequenceNumber: m.sequenceNumber,
            consensusTimestamp: m.consensusTimestamp,
            payer: m.payer,
            canonical: canonicalize(m.message),
          })),
        },
        null,
        2,
      )}\n`,
    )
  })

  it('pages through links.next with the same result', async () => {
    const whole = await readUntil(oneOfEachType.length)
    const paged = await readTopic({ topicId: scratchTopic, pageSize: 3 })
    expect(paged).toEqual(whole)
  })

  it('reads from a given sequence number', async () => {
    const tail = await readTopic({ topicId: scratchTopic, fromSequence: 8 })
    expect(tail.messages.map((m) => m.message)).toEqual(oneOfEachType.slice(7))
    expect(tail.nextSequence).toBe(oneOfEachType.length + 1)
  })

  it('returns transaction ids the Mirror Node knows, for this topic', async () => {
    for (const { txId } of posted) {
      const response = await fetch(`${config.mirrorNodeUrl}/api/v1/transactions/${txId}`)
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        transactions: { entity_id: string; name: string; result: string }[]
      }
      expect(body.transactions[0]).toMatchObject({
        entity_id: scratchTopic,
        name: 'CONSENSUSSUBMITMESSAGE',
        result: 'SUCCESS',
      })
    }
  })
})

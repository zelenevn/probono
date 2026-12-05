import { config } from '@probono/shared'
import { loadPayerAccount } from './account.ts'
import { type CliContext, configured, type ToolsContext } from './cli-support.ts'
import { ToolsError } from './errors.ts'
import { POLICY_KEY_ENV, parsePolicyKeyHex } from './grant-account.ts'
import { hederaPoster } from './hedera-post.ts'
import { type MirrorOptions, mirrorTopicReader, type TopicReader } from './mirror.ts'
import type { QuoteFn } from './price-probe.ts'
import type { PostMessage } from './publish.ts'
import { quoteProvider } from './quote.ts'
import { defaultRecordsDir, RECORDS_DIR_ENV } from './records.ts'
import {
  SIGNER_TOKEN_ENV,
  SIGNER_URL_ENV,
  type SignerClient,
  signerClient,
} from './signer-client.ts'

export const AGENT_NAME_ENV = 'AGENT_ENS_NAME'
export const REQUEST_TOPIC_ENV = 'REQUEST_FEED_TOPIC_ID'
export const RECEIPT_TOPIC_ENV = 'RECEIPT_LOG_TOPIC_ID'
const DEFAULT_SIGNER_URL = 'http://localhost:8081'

type Env = ToolsContext['env']

export function setting(env: Env, name: string): string {
  const value = configured(env, name)
  if (!value) throw new ToolsError('config_invalid', `environment variable ${name} is not set`)
  return value
}

export function signerUrlOf(env: Env): string {
  return configured(env, SIGNER_URL_ENV) ?? DEFAULT_SIGNER_URL
}

export function signerFrom(context: ToolsContext): SignerClient {
  if (context.signer) return context.signer
  return signerClient({
    url: signerUrlOf(context.env),
    token: configured(context.env, SIGNER_TOKEN_ENV),
    fetch: context.fetch,
  })
}

export function grantReaderFrom(context: ToolsContext): Pick<SignerClient, 'grant'> {
  return { grant: (grantId) => signerFrom(context).grant(grantId) }
}

export function requestTopic(env: Env): string {
  return configured(env, REQUEST_TOPIC_ENV) ?? config.topics.requests.id
}

export function receiptTopic(env: Env): string {
  return configured(env, RECEIPT_TOPIC_ENV) ?? config.topics.receipts.id
}

export async function requestFeedPoster(context: ToolsContext): Promise<PostMessage> {
  if (context.post) return context.post
  const account = await loadPayerAccount(context.env, { fetch: context.fetch })
  return hederaPoster(account, requestTopic(context.env))
}

export function topicReaderFrom(
  context: ToolsContext,
  topicId: string,
  options: MirrorOptions = {},
): TopicReader {
  const { readTopic } = context
  if (readTopic) return (fromSequence) => readTopic(topicId, fromSequence)
  return mirrorTopicReader(topicId, { ...options, fetch: context.fetch })
}

export function quoterFrom(context: ToolsContext): QuoteFn {
  return (endpoint, request) => quoteProvider(endpoint, request, { fetch: context.fetch })
}

export function policyKeyHexFrom(env: Env): string {
  return parsePolicyKeyHex(configured(env, POLICY_KEY_ENV))
}

export function recordsDirOf(env: Env): string {
  return env[RECORDS_DIR_ENV] || defaultRecordsDir()
}

export function printTransaction(
  context: CliContext,
  transactionId: string,
  hashscanUrl: string,
): void {
  context.stdout(`transaction ${transactionId}`)
  context.stdout(`hashscan    ${hashscanUrl}`)
}

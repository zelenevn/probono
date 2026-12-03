import type { LabApplication, PluginNetwork } from './api'

export type EnvLine = { text: string; comment?: boolean }

/** Non-secret plugin settings in .env format. Never add a key here. */
export function pluginEnvLines(
  application: Pick<LabApplication, 'ensName' | 'agentAccount'>,
  network: PluginNetwork,
  indexerUrl: string,
): EnvLine[] {
  return [
    { text: '# Probono plugin settings', comment: true },
    { text: 'AGENT_ROLE=lab' },
    { text: `AGENT_ENS_NAME=${application.ensName}` },
    { text: `AGENT_ACCOUNT_ID=${application.agentAccount}` },
    { text: `HEDERA_NETWORK=${network.hederaNetwork}` },
    { text: `REQUEST_FEED_TOPIC_ID=${network.requestFeedTopicId}` },
    { text: `RECEIPT_LOG_TOPIC_ID=${network.receiptLogTopicId}` },
    { text: `INDEXER_URL=${indexerUrl}` },
    { text: `ENS_PARENT_NAME=${network.ensParentName}` },
    { text: '# Your agent key stays on your machine.', comment: true },
    { text: '# Probono never sees or stores it.', comment: true },
  ]
}

export const envText = (lines: EnvLine[]) => `${lines.map((l) => l.text).join('\n')}\n`

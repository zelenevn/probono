import type { LabApplication, PluginNetwork } from './api'

const dayMonth = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
})
const dayMonthYear = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
})
const time = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'UTC',
})

/** "8 Dec" */
export const formatDay = (iso: string) => dayMonth.format(new Date(iso))
/** "28 Nov 2026" */
export const formatDate = (iso: string) => dayMonthYear.format(new Date(iso))
/** "27 Nov, 09:12 UTC" */
export const formatDayTime = (iso: string) => {
  const d = new Date(iso)
  return `${dayMonth.format(d)}, ${time.format(d)} UTC`
}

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

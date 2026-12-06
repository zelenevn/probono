import { toMirrorTxId } from './txid'

const HASHSCAN = 'https://hashscan.io/testnet'

// TODO(milestone 2): confirm with a real payment that HashScan opens transactions by Mirror Node ID.
export const hashscanTransaction = (txId: string) =>
  `${HASHSCAN}/transaction/${encodeURIComponent(toMirrorTxId(txId))}`
/** A transaction by its consensus timestamp, such as an HCS message's: `1796507591.045904911`. */
export const hashscanAtTimestamp = (timestamp: string) =>
  `${HASHSCAN}/transaction/${encodeURIComponent(timestamp)}`
export const hashscanAccount = (accountId: string) => `${HASHSCAN}/account/${accountId}`
export const hashscanTopic = (topicId: string) => `${HASHSCAN}/topic/${topicId}`
export const ensExplorerName = (name: string) => `https://sepolia.explorer.ens.domains/${name}`

import { MIRROR_URL } from "./env.js";

export type MirrorTransaction = {
  transaction_id: string;
  result: string;
  consensus_timestamp: string;
  valid_start_timestamp: string;
  valid_duration_seconds: string;
  node: string;
  charged_tx_fee: number;
  transfers: { account: string; amount: number }[];
  token_transfers: { token_id: string; account: string; amount: number }[];
};

export type MirrorConfirmation = MirrorTransaction & { observedAtMs: number };

const POLL_INTERVAL_MS = 500;

export function toMirrorId(transactionId: string): string {
  const match = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(transactionId);
  if (!match) {
    return transactionId;
  }
  return `${match[1]}-${match[2]}-${match[3].padStart(9, "0")}`;
}

export function hashscanLink(transactionId: string): string {
  return `https://hashscan.io/testnet/transaction/${toMirrorId(transactionId)}`;
}

export async function waitForMirror(transactionId: string, timeoutMs = 60_000): Promise<MirrorConfirmation> {
  const mirrorId = toMirrorId(transactionId);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${MIRROR_URL}/api/v1/transactions/${mirrorId}`);
    if (response.ok) {
      const body = (await response.json()) as { transactions: MirrorTransaction[] };
      const parent = body.transactions[0];
      if (parent) {
        return { ...parent, observedAtMs: Date.now() };
      }
    }
    await new Promise((done) => setTimeout(done, POLL_INTERVAL_MS));
  }
  throw new Error(`Mirror Node has no record of ${transactionId} after ${timeoutMs} ms`);
}

export async function confirmOnMirror(label: string, transactionId: string): Promise<MirrorConfirmation> {
  const record = await waitForMirror(transactionId);
  console.log(`[${label}] mirror result=${record.result} id=${record.transaction_id}`);
  console.log(`[${label}] mirror ${MIRROR_URL}/api/v1/transactions/${toMirrorId(transactionId)}`);
  console.log(`[${label}] hashscan ${hashscanLink(transactionId)}`);
  if (record.result !== "SUCCESS") {
    throw new Error(`${label}: Mirror Node result is ${record.result}`);
  }
  return record;
}

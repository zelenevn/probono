import { AccountId, Client, PrivateKey, PublicKey, Transaction } from "@hiero-ledger/sdk";
import { inspectTransactionBytes, type TransactionInspection } from "./inspect.js";
import { readNodeCopies, TransactionRefusedError } from "./node-copies.js";
import { buildFrozenTransfer, type PaymentRequest } from "./payment-request.js";
import { cosignTransactionBytes } from "./policy-cosigner.js";

const MINIMUM_REMAINING_VALIDITY_MS = 30_000;
const MAXIMUM_VALID_START_AHEAD_MS = 10_000;

function refuse(reason: string, message: string): never {
  throw new TransactionRefusedError(reason, message);
}

function validStartMs(inspection: TransactionInspection): number {
  return Number(inspection.validStart.split(".")[0]) * 1000;
}

function assertBodiesMatchRequest(bytes: Uint8Array, request: PaymentRequest, client: Client): void {
  const received = readNodeCopies(bytes);
  const transactionId = Transaction.fromBytes(bytes).transactionId;
  if (!transactionId) {
    refuse("body_mismatch", "received transaction has no transaction ID");
  }
  if (transactionId.accountId?.toString() !== request.feePayer) {
    refuse("fee_payer_mismatch", `fee payer ${transactionId.accountId} is not ${request.feePayer}`);
  }
  const expected = readNodeCopies(
    buildFrozenTransfer(request, client, {
      transactionId,
      nodeAccountIds: received.map((copy) => AccountId.fromString(copy.nodeAccountId)),
    }).toBytes(),
  );
  if (expected.length !== received.length) {
    refuse("body_mismatch", `received ${received.length} node copies, rebuilt ${expected.length}`);
  }
  received.forEach((copy, index) => {
    const rebuilt = expected[index];
    if (rebuilt.nodeAccountId !== copy.nodeAccountId || !Buffer.from(rebuilt.bodyBytes).equals(Buffer.from(copy.bodyBytes))) {
      refuse("body_mismatch", `copy ${index} for node ${copy.nodeAccountId} differs from the transfer rebuilt from the request`);
    }
  });
}

function assertSigners(inspection: TransactionInspection): void {
  if (!inspection.signedBy.includes("policy") || inspection.signedBy.includes("lab")) {
    refuse("unexpected_signers", `signed by ${inspection.signedBy.join(",") || "nobody"}, expected policy only`);
  }
  if (inspection.unknownSignerCount > 0) {
    refuse("unknown_signers", `${inspection.unknownSignerCount} signature(s) from keys outside the grant`);
  }
}

function assertValidityWindow(inspection: TransactionInspection, nowMs: number): void {
  const startMs = validStartMs(inspection);
  if (startMs > nowMs + MAXIMUM_VALID_START_AHEAD_MS) {
    refuse("valid_start_in_future", `valid start ${inspection.validStartIso} is more than 10 s ahead`);
  }
  if (startMs + inspection.validDurationSeconds * 1000 - nowMs < MINIMUM_REMAINING_VALIDITY_MS) {
    refuse("validity_too_short", "less than 30 s of the validity window left");
  }
}

export async function countersignAsLab(
  bytes: Uint8Array,
  request: PaymentRequest,
  grantKeys: Record<"lab" | "policy" | "refund", PublicKey>,
  labKey: PrivateKey,
  client: Client,
  nowMs = Date.now(),
): Promise<{ bytes: Uint8Array; inspection: TransactionInspection }> {
  const inspection = inspectTransactionBytes(bytes, grantKeys);
  assertBodiesMatchRequest(bytes, request, client);
  assertSigners(inspection);
  assertValidityWindow(inspection, nowMs);
  return { bytes: await cosignTransactionBytes(bytes, labKey), inspection };
}

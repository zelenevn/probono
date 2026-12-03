import { Client, PrivateKey } from "@hiero-ledger/sdk";
import { buildFrozenTransfer, type PaymentRequest } from "./payment-request.js";

export async function buildAndSignAsPolicy(
  request: PaymentRequest,
  policyKey: PrivateKey,
  client: Client,
): Promise<Uint8Array> {
  const frozen = buildFrozenTransfer(request, client);
  const signed = await frozen.sign(policyKey);
  return signed.toBytes();
}

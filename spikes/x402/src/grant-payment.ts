import { Client, PrivateKey, TransferTransaction } from "@hiero-ledger/sdk";
import type { PaymentRequirements } from "@x402/core/types";
import { requireEnv } from "./env.js";
import { buildFrozenTransfer, type PaymentRequest } from "./payment-request.js";

export type GrantKeys = { lab: PrivateKey; policy: PrivateKey; refund: PrivateKey };

export function loadGrant(): { accountId: string; keys: GrantKeys } {
  return {
    accountId: requireEnv("GRANT_ACCOUNT_ID"),
    keys: {
      lab: PrivateKey.fromStringDer(requireEnv("GRANT_LAB_KEY")),
      policy: PrivateKey.fromStringDer(requireEnv("GRANT_POLICY_KEY")),
      refund: PrivateKey.fromStringDer(requireEnv("GRANT_REFUND_KEY")),
    },
  };
}

export function publicKeysOf(keys: GrantKeys) {
  return { lab: keys.lab.publicKey, policy: keys.policy.publicKey, refund: keys.refund.publicKey };
}

export function buildUnsignedPayment(payer: string, requirements: PaymentRequirements): TransferTransaction {
  const client = Client.forTestnet();
  try {
    return buildFrozenTransfer(requestFromRequirements(payer, requirements), client);
  } finally {
    client.close();
  }
}

export function requestFromRequirements(grantAccountId: string, requirements: PaymentRequirements): PaymentRequest {
  const feePayer = requirements.extra?.feePayer;
  if (typeof feePayer !== "string") {
    throw new Error("requirements.extra.feePayer is missing");
  }
  return {
    grantAccountId,
    payTo: requirements.payTo,
    amount: BigInt(requirements.amount),
    asset: requirements.asset,
    feePayer,
  };
}

export async function signAsLab(
  payer: string,
  requirements: PaymentRequirements,
  labKey: PrivateKey,
): Promise<Uint8Array> {
  const frozen = buildUnsignedPayment(payer, requirements);
  const signed = await frozen.sign(labKey);
  return signed.toBytes();
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

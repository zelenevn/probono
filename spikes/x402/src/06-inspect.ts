import { PrivateKey } from "@hiero-ledger/sdk";
import { HBAR, optionalEnv, usdcTokenId } from "./env.js";
import { exactRequirements } from "./facilitator.js";
import { buildUnsignedPayment, loadGrant, publicKeysOf, type GrantKeys } from "./grant-payment.js";
import { inspectTransactionBytes } from "./inspect.js";
import { cosignTransactionBytes } from "./policy-cosigner.js";

const OFFLINE_PAYER = "0.0.1001";
const OFFLINE_PAYEE = "0.0.1002";
const OFFLINE_FEE_PAYER = "0.0.7162784";
const useHbar = process.argv.includes("--hbar");

function grantOrThrowaway(): { accountId: string; keys: GrantKeys; payTo: string; offline: boolean } {
  if (optionalEnv("GRANT_ACCOUNT_ID")) {
    return { ...loadGrant(), payTo: optionalEnv("PROVIDER_ACCOUNT_ID") ?? OFFLINE_PAYEE, offline: false };
  }
  return {
    accountId: OFFLINE_PAYER,
    keys: { lab: PrivateKey.generateED25519(), policy: PrivateKey.generateED25519(), refund: PrivateKey.generateED25519() },
    payTo: OFFLINE_PAYEE,
    offline: true,
  };
}

const grant = grantOrThrowaway();
const requirements = exactRequirements({
  asset: useHbar ? HBAR : usdcTokenId(),
  amount: useHbar ? 1_000_000n : 10_000n,
  payTo: grant.payTo,
  feePayer: OFFLINE_FEE_PAYER,
});
const namedKeys = publicKeysOf(grant.keys);
console.log(`[step6] ${grant.offline ? "offline, throwaway keys" : `grant ${grant.accountId}`}; nothing is submitted`);

const unsignedBytes = buildUnsignedPayment(grant.accountId, requirements).toBytes();
console.log(`[step6] unsigned ${JSON.stringify(inspectTransactionBytes(unsignedBytes, namedKeys), null, 2)}`);

const labBytes = await cosignTransactionBytes(unsignedBytes, grant.keys.lab);
console.log(`[step6] lab signed ${JSON.stringify(inspectTransactionBytes(labBytes, namedKeys), null, 2)}`);

const bothBytes = await cosignTransactionBytes(labBytes, grant.keys.policy);
const both = inspectTransactionBytes(bothBytes, namedKeys);
console.log(`[step6] lab+policy signedBy=${both.signedBy.join(",")} notSignedBy=${both.notSignedBy.join(",")} unknown=${both.unknownSignerCount}`);

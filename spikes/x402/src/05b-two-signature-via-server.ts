import type { ClientHederaSigner } from "@x402/hedera";
import type { PaymentRequirements } from "@x402/core/types";
import { HBAR, requireEnv, usdcTokenId } from "./env.js";
import { chooseFacilitator } from "./facilitator.js";
import { buildUnsignedPayment, loadGrant, toBase64, type GrantKeys } from "./grant-payment.js";
import { payThroughStubServer } from "./pay-through-server.js";
import { cosignTransactionBytes } from "./policy-cosigner.js";

const ONE_CENT_USDC = 10_000n;
const ONE_HUNDREDTH_HBAR_IN_TINYBARS = 1_000_000n;
const useHbar = process.argv.includes("--hbar");

function twoSignatureSigner(accountId: string, keys: GrantKeys): ClientHederaSigner {
  return {
    accountId,
    createPartiallySignedTransferTransaction: async (requirements: PaymentRequirements) => {
      const labBytes = (await buildUnsignedPayment(accountId, requirements).sign(keys.lab)).toBytes();
      return toBase64(await cosignTransactionBytes(labBytes, keys.policy));
    },
  };
}

const grant = loadGrant();
const facilitator = await chooseFacilitator();
console.log(`[step5b] facilitator ${facilitator.url} feePayer=${facilitator.feePayer}, payer ${grant.accountId}`);
const result = await payThroughStubServer({
  label: "step5b",
  facilitatorUrl: facilitator.url,
  payTo: requireEnv("PROVIDER_ACCOUNT_ID"),
  asset: useHbar ? HBAR : usdcTokenId(),
  amount: useHbar ? ONE_HUNDREDTH_HBAR_IN_TINYBARS : ONE_CENT_USDC,
  signer: twoSignatureSigner(grant.accountId, grant.keys),
});
console.log(`[step5b] RESULT: settled ${result.transactionId}; first signature->paid response ${result.elapsedMs.toFixed(0)} ms`);

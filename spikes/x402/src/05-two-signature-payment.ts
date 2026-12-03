import { HBAR, usdcTokenId, requireEnv } from "./env.js";
import { chooseFacilitator, exactRequirements, fetchSupported, hederaTestnetKind, paymentPayloadFor, postSettle, postVerify } from "./facilitator.js";
import { buildUnsignedPayment, loadGrant, publicKeysOf, toBase64 } from "./grant-payment.js";
import { inspectTransactionBytes } from "./inspect.js";
import { confirmOnMirror } from "./mirror.js";
import { cosignTransactionBytes } from "./policy-cosigner.js";
import { buildTimeline } from "./timeline.js";

const ONE_CENT_USDC = 10_000n;
const ONE_HUNDREDTH_HBAR_IN_TINYBARS = 1_000_000n;

async function facilitatorFromArgs(): Promise<{ url: string; feePayer: string }> {
  const url = process.argv.slice(2).find((arg) => arg.startsWith("http"));
  if (!url) {
    return chooseFacilitator();
  }
  const feePayer = hederaTestnetKind((await fetchSupported(url)).kinds)?.extra?.feePayer;
  if (typeof feePayer !== "string") {
    throw new Error(`${url} does not list hedera:testnet`);
  }
  return { url: url.replace(/\/+$/, ""), feePayer };
}

const useHbar = process.argv.includes("--hbar");
const grant = loadGrant();
const facilitator = await facilitatorFromArgs();
const requirements = exactRequirements({
  asset: useHbar ? HBAR : usdcTokenId(),
  amount: useHbar ? ONE_HUNDREDTH_HBAR_IN_TINYBARS : ONE_CENT_USDC,
  payTo: requireEnv("PROVIDER_ACCOUNT_ID"),
  feePayer: facilitator.feePayer,
});
const namedKeys = publicKeysOf(grant.keys);
console.log(`[step5] facilitator ${facilitator.url} feePayer=${facilitator.feePayer}`);
console.log(`[step5] requirements ${JSON.stringify(requirements)}`);

const unsigned = buildUnsignedPayment(grant.accountId, requirements);
const firstSignatureAt = performance.now();
const firstSignatureMs = Date.now();
const labBytes = (await unsigned.sign(grant.keys.lab)).toBytes();
console.log(`[step5] after lab signature ${JSON.stringify(inspectTransactionBytes(labBytes, namedKeys), null, 2)}`);

const cosignedBytes = await cosignTransactionBytes(labBytes, grant.keys.policy);
const cosignedAt = performance.now();
const inspection = inspectTransactionBytes(cosignedBytes, namedKeys);
console.log(`[step5] after policy signature signedBy=${inspection.signedBy.join(",")} nodes=${inspection.nodeAccountIds.length}`);

const paymentPayload = paymentPayloadFor(requirements, toBase64(cosignedBytes));
const verify = await postVerify(facilitator.url, paymentPayload, requirements);
const verifiedAt = performance.now();
console.log(`[step5] /verify HTTP ${verify.status} body ${verify.text}`);
const verifyBody = verify.body as { isValid?: boolean };
if (!verifyBody.isValid) {
  console.log("[step5] RESULT: rejected at /verify; not settling");
  process.exit(1);
}

const settle = await postSettle(facilitator.url, paymentPayload, requirements);
const settledAt = performance.now();
const settleResponseMs = Date.now();
console.log(`[step5] /settle HTTP ${settle.status} body ${settle.text}`);
const settleBody = settle.body as { success?: boolean; transaction?: string };
if (!settleBody.success || !settleBody.transaction) {
  console.log("[step5] RESULT: rejected at /settle");
  process.exit(1);
}
const confirmation = await confirmOnMirror("step5", settleBody.transaction);
const mirroredAt = performance.now();
const timeline = buildTimeline({
  validStart: inspection.validStart,
  firstSignatureMs,
  settleResponseMs,
  consensusTimestamp: confirmation.consensus_timestamp,
  mirrorConfirmedMs: confirmation.observedAtMs,
});
console.log(`[step5] timeline ${JSON.stringify(timeline, null, 2)}`);
console.log(
  `[step5] timings ms: lab->policy ${(cosignedAt - firstSignatureAt).toFixed(0)}, ` +
    `first signature->verify response ${(verifiedAt - firstSignatureAt).toFixed(0)}, ` +
    `first signature->settle response ${(settledAt - firstSignatureAt).toFixed(0)}, ` +
    `first signature->mirror SUCCESS ${(mirroredAt - firstSignatureAt).toFixed(0)}`,
);
console.log(`[step5] RESULT: two-signature payment settled ${settleBody.transaction}`);

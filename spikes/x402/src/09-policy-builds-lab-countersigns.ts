import { Client, PrivateKey } from "@hiero-ledger/sdk";
import { HBAR, requireEnv, usdcTokenId } from "./env.js";
import { chooseFacilitator, exactRequirements, fetchSupported, hederaTestnetKind, paymentPayloadFor, postSettle, postVerify } from "./facilitator.js";
import { loadGrant, publicKeysOf, toBase64 } from "./grant-payment.js";
import { countersignAsLab } from "./lab-countersign.js";
import { confirmOnMirror } from "./mirror.js";
import { TransactionRefusedError } from "./node-copies.js";
import type { PaymentRequest } from "./payment-request.js";
import { buildAndSignAsPolicy } from "./policy-builder.js";
import { buildTimeline } from "./timeline.js";

const ONE_HUNDREDTH_HBAR_IN_TINYBARS = 1_000_000n;
const ONE_CENT_USDC = 10_000n;
const UNRELATED_ACCOUNT = "0.0.9999999";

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

const useUsdc = process.argv.includes("--usdc");
const asset = useUsdc ? usdcTokenId() : HBAR;
const otherAsset = useUsdc ? HBAR : usdcTokenId();
const grant = loadGrant();
const grantKeys = publicKeysOf(grant.keys);
const facilitator = await facilitatorFromArgs();
const request: PaymentRequest = {
  grantAccountId: grant.accountId,
  payTo: requireEnv("PROVIDER_ACCOUNT_ID"),
  amount: useUsdc ? ONE_CENT_USDC : ONE_HUNDREDTH_HBAR_IN_TINYBARS,
  asset,
  feePayer: facilitator.feePayer,
};
const client = Client.forTestnet();

async function labRefusal(name: string, policyBuilt: PaymentRequest, policyKey: PrivateKey): Promise<boolean> {
  const bytes = await buildAndSignAsPolicy(policyBuilt, policyKey, client);
  try {
    await countersignAsLab(bytes, request, grantKeys, grant.keys.lab, client);
    console.log(`[step9] refusal check "${name}": WRONGLY COUNTERSIGNED`);
    return false;
  } catch (error) {
    const reason = error instanceof TransactionRefusedError ? error.reason : (error as Error).message;
    console.log(`[step9] refusal check "${name}": lab refused (${reason})`);
    return true;
  }
}

try {
  console.log(`[step9] facilitator ${facilitator.url} feePayer=${facilitator.feePayer}`);
  console.log(`[step9] request ${JSON.stringify({ ...request, amount: request.amount.toString() })}`);

  const refusals = [
    await labRefusal("policy built a different payee", { ...request, payTo: UNRELATED_ACCOUNT }, grant.keys.policy),
    await labRefusal("policy built a larger amount", { ...request, amount: request.amount * 10n }, grant.keys.policy),
    await labRefusal("policy built for another fee payer", { ...request, feePayer: UNRELATED_ACCOUNT }, grant.keys.policy),
    await labRefusal("policy built a different asset", { ...request, asset: otherAsset }, grant.keys.policy),
    await labRefusal("signed by the refund key, not policy", request, grant.keys.refund),
  ];
  if (refusals.includes(false)) {
    throw new Error("a lab-side refusal check failed; not paying");
  }

  const firstSignatureMs = Date.now();
  const policyBytes = await buildAndSignAsPolicy(request, grant.keys.policy, client);
  const countersigned = await countersignAsLab(policyBytes, request, grantKeys, grant.keys.lab, client);
  const labSignedMs = Date.now();
  console.log(
    `[step9] lab accepted: fee payer ${countersigned.inspection.transactionIdAccount}, ${countersigned.inspection.nodeCopyCount} identical node copies, ` +
      `movements ${JSON.stringify(countersigned.inspection.movements)}, signed before lab: ${countersigned.inspection.signedBy.join(",")}`,
  );

  const requirements = exactRequirements(request);
  const paymentPayload = paymentPayloadFor(requirements, toBase64(countersigned.bytes));
  const verify = await postVerify(facilitator.url, paymentPayload, requirements);
  console.log(`[step9] /verify HTTP ${verify.status} body ${verify.text}`);
  if ((verify.body as { isValid?: boolean }).isValid !== true) {
    throw new Error("rejected at /verify");
  }
  const settle = await postSettle(facilitator.url, paymentPayload, requirements);
  const settleResponseMs = Date.now();
  console.log(`[step9] /settle HTTP ${settle.status} body ${settle.text}`);
  const settleBody = settle.body as { success?: boolean; transaction?: string };
  if (!settleBody.success || !settleBody.transaction) {
    throw new Error("rejected at /settle");
  }
  const confirmation = await confirmOnMirror("step9", settleBody.transaction);
  const timeline = buildTimeline({
    validStart: countersigned.inspection.validStart,
    firstSignatureMs,
    settleResponseMs,
    consensusTimestamp: confirmation.consensus_timestamp,
    mirrorConfirmedMs: confirmation.observedAtMs,
  });
  console.log(`[step9] timeline (first signature = policy) ${JSON.stringify({ ...timeline, policyToLabSignedMs: labSignedMs - firstSignatureMs }, null, 2)}`);
  console.log(`[step9] RESULT: policy-built, lab-countersigned payment settled ${settleBody.transaction}`);
} finally {
  client.close();
}

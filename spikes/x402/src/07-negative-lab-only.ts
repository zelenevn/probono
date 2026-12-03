import { PrivateKey } from "@hiero-ledger/sdk";
import { HBAR, optionalEnv, requireEnv, usdcTokenId } from "./env.js";
import {
  HOSTED_FACILITATORS,
  exactRequirements,
  fetchSupported,
  hederaTestnetKind,
  paymentPayloadFor,
  postVerify,
} from "./facilitator.js";
import { buildUnsignedPayment, loadGrant, publicKeysOf, toBase64 } from "./grant-payment.js";
import { inspectTransactionBytes } from "./inspect.js";

const ONE_CENT_USDC = 10_000n;
const ONE_HUNDREDTH_HBAR_IN_TINYBARS = 1_000_000n;
const useHbar = process.argv.includes("--hbar");

const grant = loadGrant();
const namedKeys = publicKeysOf(grant.keys);
const outsider = PrivateKey.generateED25519();
const localUrl = optionalEnv("LOCAL_FACILITATOR_URL");
const targets = [...HOSTED_FACILITATORS, ...(localUrl ? [{ name: "local", url: localUrl }] : [])];

const variants = {
  "lab only": [grant.keys.lab],
  "lab + outsider key": [grant.keys.lab, outsider],
};

for (const target of targets) {
  const feePayer = hederaTestnetKind((await fetchSupported(target.url)).kinds)?.extra?.feePayer;
  if (typeof feePayer !== "string") {
    console.log(`[step7] ${target.name}: no hedera:testnet kind, skipped`);
    continue;
  }
  const requirements = exactRequirements({
    asset: useHbar ? HBAR : usdcTokenId(),
    amount: useHbar ? ONE_HUNDREDTH_HBAR_IN_TINYBARS : ONE_CENT_USDC,
    payTo: requireEnv("PROVIDER_ACCOUNT_ID"),
    feePayer,
  });
  for (const [variant, signers] of Object.entries(variants)) {
    let transaction = buildUnsignedPayment(grant.accountId, requirements);
    for (const signer of signers) {
      transaction = await transaction.sign(signer);
    }
    const bytes = transaction.toBytes();
    const signedBy = inspectTransactionBytes(bytes, namedKeys).signedBy;
    const verify = await postVerify(target.url, paymentPayloadFor(requirements, toBase64(bytes)), requirements);
    const accepted = (verify.body as { isValid?: boolean }).isValid === true;
    console.log(`[step7] ${target.name} (${variant}; grant keys signed: ${signedBy.join(",")}) /verify HTTP ${verify.status} body ${verify.text}`);
    console.log(`[step7] ${target.name} (${variant}) ${accepted ? "WRONGLY ACCEPTED, not settling" : "rejected as expected"}`);
  }
}

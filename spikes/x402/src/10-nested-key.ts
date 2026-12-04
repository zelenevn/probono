import {
  AccountCreateTransaction,
  AccountId,
  Client,
  KeyList,
  PrivateKey,
  TokenId,
  TransactionId,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import { MIRROR_URL, operator, optionalEnv, requireEnv, saveSpikeEnv, usdcTokenId } from "./env.js";
import { exactRequirements, fetchSupported, hederaTestnetKind, HOSTED_FACILITATORS, paymentPayloadFor, postSettle, postVerify } from "./facilitator.js";
import { toBase64 } from "./grant-payment.js";
import { countersignAsLab } from "./lab-countersign.js";
import { confirmOnMirror } from "./mirror.js";
import { buildFrozenTransfer, type PaymentRequest } from "./payment-request.js";
import { buildAndSignAsPolicy } from "./policy-builder.js";

const FUNDING_USDC = 50_000n;
const PAYMENT_USDC = 10_000n;
const BALANCE_POLL_ATTEMPTS = 30;
const BLOCKY402 = HOSTED_FACILITATORS[0].url;

type NestedGrant = { accountId: string; lab: PrivateKey; policy: PrivateKey; refund: PrivateKey };

const payer = await operator();
const token = usdcTokenId();
const operatorClient = Client.forTestnet().setOperator(payer.id, payer.key);
const unsignedClient = Client.forTestnet();

function present<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`the SDK returned no ${label}`);
  }
  return value;
}

function nestedGrantKey(policy: PrivateKey, lab: PrivateKey, refund: PrivateKey): KeyList {
  return new KeyList([policy.publicKey, new KeyList([lab.publicKey, refund.publicKey], 1)]);
}

async function mirrorJson<T>(path: string): Promise<T> {
  const response = await fetch(`${MIRROR_URL}${path}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    throw new Error(`Mirror Node ${path} answered HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

async function usdcBalance(accountId: string): Promise<bigint | null> {
  const body = await mirrorJson<{ tokens?: { token_id: string; balance: number }[] }>(
    `/api/v1/accounts/${accountId}/tokens?token.id=${token}`,
  );
  if (!Array.isArray(body.tokens)) {
    throw new Error(`Mirror Node token list for ${accountId} is malformed`);
  }
  const relation = body.tokens.find((entry) => entry.token_id === token);
  return relation ? BigInt(relation.balance) : null;
}

async function waitForUsdcBalance(accountId: string, expected: bigint): Promise<void> {
  for (let attempt = 0; attempt < BALANCE_POLL_ATTEMPTS; attempt += 1) {
    if ((await usdcBalance(accountId)) === expected) {
      return;
    }
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error(`USDC balance of ${accountId} did not reach ${expected} on the Mirror Node`);
}

async function createNestedGrant(): Promise<NestedGrant> {
  saveSpikeEnv({});
  const lab = PrivateKey.generateED25519();
  const policy = PrivateKey.generateED25519();
  const refund = PrivateKey.generateED25519();
  const created = await new AccountCreateTransaction()
    .setKeyWithoutAlias(nestedGrantKey(policy, lab, refund))
    .setMaxAutomaticTokenAssociations(1)
    .setAccountMemo("probono:spike:nested-key")
    .execute(operatorClient);
  const accountId = present((await created.getReceipt(operatorClient)).accountId, "created account ID").toString();
  saveSpikeEnv({
    NESTED_GRANT_ACCOUNT_ID: accountId,
    NESTED_GRANT_LAB_KEY: lab.toStringDer(),
    NESTED_GRANT_POLICY_KEY: policy.toStringDer(),
    NESTED_GRANT_REFUND_KEY: refund.toStringDer(),
  });
  console.log(`[step10] created ${accountId} with KeyList [policy, threshold 1 of (lab, refund)]; keys saved to .env.spike`);
  console.log(`[step10] public keys policy=${policy.publicKey.toStringRaw()} lab=${lab.publicKey.toStringRaw()} refund=${refund.publicKey.toStringRaw()}`);
  await confirmOnMirror("step10-create", present(created.transactionId, "creation transaction ID").toString());
  return { accountId, lab, policy, refund };
}

function loadNestedGrant(accountId: string): NestedGrant {
  return {
    accountId,
    lab: PrivateKey.fromStringDer(requireEnv("NESTED_GRANT_LAB_KEY")),
    policy: PrivateKey.fromStringDer(requireEnv("NESTED_GRANT_POLICY_KEY")),
    refund: PrivateKey.fromStringDer(requireEnv("NESTED_GRANT_REFUND_KEY")),
  };
}

async function fund(grant: NestedGrant): Promise<void> {
  if ((await usdcBalance(grant.accountId)) !== null) {
    console.log(`[step10] ${grant.accountId} already holds USDC, not funding again`);
    return;
  }
  const funded = await new TransferTransaction()
    .addTokenTransfer(TokenId.fromString(token), AccountId.fromString(payer.id), -FUNDING_USDC)
    .addTokenTransfer(TokenId.fromString(token), AccountId.fromString(grant.accountId), FUNDING_USDC)
    .execute(operatorClient);
  await funded.getReceipt(operatorClient);
  await confirmOnMirror("step10-fund", present(funded.transactionId, "funding transaction ID").toString());
  await waitForUsdcBalance(grant.accountId, FUNDING_USDC);
}

async function pay(grant: NestedGrant, request: PaymentRequest): Promise<string> {
  const grantKeys = { lab: grant.lab.publicKey, policy: grant.policy.publicKey, refund: grant.refund.publicKey };
  const policyBytes = await buildAndSignAsPolicy(request, grant.policy, unsignedClient);
  const countersigned = await countersignAsLab(policyBytes, request, grantKeys, grant.lab, unsignedClient);
  console.log(`[step10] lab accepted policy-built bytes; signed before lab: ${countersigned.inspection.signedBy.join(",")}`);
  const requirements = exactRequirements(request);
  const paymentPayload = paymentPayloadFor(requirements, toBase64(countersigned.bytes));
  const verify = await postVerify(BLOCKY402, paymentPayload, requirements);
  console.log(`[step10] payment /verify HTTP ${verify.status} body ${verify.text}`);
  if ((verify.body as { isValid?: boolean }).isValid !== true) {
    throw new Error("policy + lab payment rejected at /verify");
  }
  const settle = await postSettle(BLOCKY402, paymentPayload, requirements);
  console.log(`[step10] payment /settle HTTP ${settle.status} body ${settle.text}`);
  const settleBody = settle.body as { success?: boolean; transaction?: string };
  if (!settleBody.success || !settleBody.transaction) {
    throw new Error("policy + lab payment rejected at /settle");
  }
  await confirmOnMirror("step10-pay", settleBody.transaction);
  return settleBody.transaction;
}

async function verifyOnly(name: string, request: PaymentRequest, signers: PrivateKey[]): Promise<boolean> {
  let transaction = buildFrozenTransfer(request, unsignedClient);
  for (const signer of signers) {
    transaction = await transaction.sign(signer);
  }
  const requirements = exactRequirements(request);
  const verify = await postVerify(BLOCKY402, paymentPayloadFor(requirements, toBase64(transaction.toBytes())), requirements);
  const body = verify.body as { isValid?: unknown; invalidReason?: unknown };
  const rejected = verify.status === 200 && body.isValid === false && typeof body.invalidReason === "string";
  console.log(`[step10] ${name} /verify HTTP ${verify.status} body ${verify.text}`);
  console.log(`[step10] ${name}: ${rejected ? "rejected as expected" : "NOT A CLEAN REJECTION"}`);
  return rejected;
}

async function refundToOperator(grant: NestedGrant, amount: bigint): Promise<string> {
  const refund = new TransferTransaction()
    .addTokenTransfer(TokenId.fromString(token), AccountId.fromString(grant.accountId), -amount)
    .addTokenTransfer(TokenId.fromString(token), AccountId.fromString(payer.id), amount)
    .setTransactionId(TransactionId.generate(AccountId.fromString(payer.id)))
    .freezeWith(operatorClient);
  await refund.sign(grant.policy);
  await refund.sign(grant.refund);
  const submitted = await refund.execute(operatorClient);
  await submitted.getReceipt(operatorClient);
  const refundId = present(submitted.transactionId, "refund transaction ID").toString();
  await confirmOnMirror("step10-refund", refundId);
  return refundId;
}

try {
  const existing = optionalEnv("NESTED_GRANT_ACCOUNT_ID");
  const grant = existing ? loadNestedGrant(existing) : await createNestedGrant();
  const account = await mirrorJson<{ key: unknown; max_automatic_token_associations: number; memo: string }>(
    `/api/v1/accounts/${grant.accountId}`,
  );
  console.log(`[step10] mirror key ${JSON.stringify(account.key)} maxAutoAssociations=${account.max_automatic_token_associations} memo=${account.memo}`);

  await fund(grant);
  const feePayer = hederaTestnetKind((await fetchSupported(BLOCKY402)).kinds)?.extra?.feePayer;
  if (typeof feePayer !== "string") {
    throw new Error("Blocky402 does not list hedera:testnet");
  }
  const request: PaymentRequest = {
    grantAccountId: grant.accountId,
    payTo: requireEnv("PROVIDER_ACCOUNT_ID"),
    amount: PAYMENT_USDC,
    asset: token,
    feePayer,
  };

  const paid = await pay(grant, request);
  const rejections = [
    await verifyOnly("policy alone", request, [grant.policy]),
    await verifyOnly("lab alone", request, [grant.lab]),
    await verifyOnly("lab and refund", request, [grant.lab, grant.refund]),
  ];

  const remaining = FUNDING_USDC - PAYMENT_USDC;
  await waitForUsdcBalance(grant.accountId, remaining);
  const refunded = await refundToOperator(grant, remaining);
  await waitForUsdcBalance(grant.accountId, 0n);

  console.log(`[step10] RESULT ${JSON.stringify({ account: grant.accountId, paid, refunded, allRejected: !rejections.includes(false) })}`);
  if (rejections.includes(false)) {
    process.exitCode = 1;
  }
} finally {
  operatorClient.close();
  unsignedClient.close();
}

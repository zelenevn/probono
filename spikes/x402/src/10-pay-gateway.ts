// Pays the provider gateway (backend/provider-gateway) for one chat completion
// in testnet HBAR, then checks the payment on the Mirror Node and that the
// gateway refuses the same payment a second time.
//
// SPENDS REAL TESTNET HBAR from HEDERA_OPERATOR_ID (the single-key payer of
// step 2), at most MAX_PAY_TINYBARS per run.
//
//   npm run pay:gateway [-- --model <id>] [-- --max-tokens <n>] [-- --prompt <text>]
//                       [-- --any-payee] [-- --no-replay]
//
// Flow: GET /v1/models when no model is given; POST /v1/chat/completions
// without payment (402, PAYMENT-REQUIRED); check the offer; sign it with the
// library client (@x402/core + @x402/hedera, as step 2); POST the same body
// bytes with PAYMENT-SIGNATURE (200, PAYMENT-RESPONSE, the model's answer);
// Mirror Node: SUCCESS and payTo credited the offered amount; POST once more
// with the same PAYMENT-SIGNATURE (expected 409 payment_replayed).
//
// Environment (loaded by env.ts from the repo .env, spikes/x402/.env, .env.spike):
//   HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY  payer (required)
//   HEDERA_NETWORK                           must be testnet or unset (env.ts refuses otherwise)
//   PROVIDER_GATEWAY_URL                     gateway base URL, default http://127.0.0.1:8083
//   PROVIDER_ACCOUNT_ID                      optional; if set, the offer's payTo must equal it unless --any-payee
//   MAX_PAY_TINYBARS                         refuse offers above this, default 10000000 (0.1 HBAR)
//   PAY_GATEWAY_MODEL                        model; --model wins; default: first model from GET /v1/models
//   PAY_GATEWAY_MAX_TOKENS                   max_tokens in the body; --max-tokens wins; default 64
//   PAY_GATEWAY_PROMPT                       user message; --prompt wins; default a harmless one-liner
//
// Private keys are never printed; the PAYMENT-SIGNATURE header is printed only as its length.

import { isDeepStrictEqual, parseArgs } from "node:util";
import { Transaction } from "@hiero-ledger/sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { createClientHederaSigner, type ClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { HBAR, NETWORK, operator, optionalEnv } from "./env.js";
import { confirmOnMirror, hashscanLink } from "./mirror.js";
import { ledgerTimestampToMs } from "./timeline.js";

const LABEL = "pay-gateway";
const DEFAULT_GATEWAY = "http://127.0.0.1:8083";
const DEFAULT_MAX_PAY_TINYBARS = 10_000_000n;
const DEFAULT_MAX_TOKENS = 64;
const DEFAULT_PROMPT = "Reply with one short sentence: what colour is a clear daytime sky?";
// Verify + model (gateway default 75 s) + settle + Mirror Node wait.
const PAID_REQUEST_TIMEOUT_MS = 180_000;

const log = (message: string) => console.log(`[${LABEL}] ${message}`);

const { values: args } = parseArgs({
  options: {
    model: { type: "string" },
    "max-tokens": { type: "string" },
    prompt: { type: "string" },
    "any-payee": { type: "boolean", default: false },
    "no-replay": { type: "boolean", default: false },
  },
});

function positiveInteger(name: string, text: string): bigint {
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(text)}`);
  }
  return BigInt(text);
}

async function firstModel(gateway: string): Promise<string> {
  const response = await fetch(`${gateway}/v1/models`, { signal: AbortSignal.timeout(20_000) });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GET /v1/models: ${response.status} ${text}`);
  }
  const list = JSON.parse(text) as { data?: { id?: unknown }[] };
  const ids = (list.data ?? []).map((model) => model.id).filter((id): id is string => typeof id === "string");
  log(`models sold: ${ids.join(", ") || "(none)"}`);
  if (ids.length === 0) {
    throw new Error("the gateway sells no model");
  }
  return ids[0];
}

function postChat(gateway: string, body: string, headers: Record<string, string> = {}, timeoutMs = 30_000) {
  return fetch(`${gateway}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Returns why the offer must not be paid, or undefined when it may. */
function refusal(offer: PaymentRequirements, cap: bigint, payer: string): string | undefined {
  if (offer.scheme !== "exact") return `scheme is ${offer.scheme}, not exact`;
  if (offer.network !== NETWORK) return `network is ${offer.network}, not ${NETWORK}`;
  if (offer.asset !== HBAR) return `asset is ${offer.asset}, not HBAR ${HBAR}`;
  if (!/^[1-9]\d*$/.test(offer.amount)) return `amount ${JSON.stringify(offer.amount)} is not a positive integer`;
  if (BigInt(offer.amount) > cap) return `amount ${offer.amount} tinybars is above MAX_PAY_TINYBARS ${cap}`;
  if (typeof offer.extra?.feePayer !== "string") return "extra.feePayer is missing";
  if (offer.payTo === payer) return `payTo ${offer.payTo} is the payer itself`;
  const expectedPayee = optionalEnv("PROVIDER_ACCOUNT_ID");
  if (expectedPayee && expectedPayee !== offer.payTo) {
    log(`WARNING: offer pays ${offer.payTo}, but PROVIDER_ACCOUNT_ID is ${expectedPayee}`);
    if (!args["any-payee"]) return "payTo differs from PROVIDER_ACCOUNT_ID (pass --any-payee to pay it anyway)";
  }
  return undefined;
}

function printFailure(what: string, response: Response, body: string): void {
  log(`${what}: HTTP ${response.status}`);
  log(`${what}: body ${body}`);
  const required = response.headers.get("PAYMENT-REQUIRED");
  if (required) {
    try {
      log(`${what}: PAYMENT-REQUIRED error=${decodePaymentRequiredHeader(required).error ?? "(none)"}`);
    } catch {
      log(`${what}: PAYMENT-REQUIRED header present but not decodable`);
    }
  }
  // The gateway sets PAYMENT-RESPONSE before its post-settle checks, so a 502
  // or 409 after settle can still name the transaction that was paid.
  printReceipt(response);
}

function printReceipt(response: Response): SettleResponse | undefined {
  const header = response.headers.get("PAYMENT-RESPONSE");
  if (!header) return undefined;
  const receipt = new x402HTTPClient(new x402Client()).getPaymentSettleResponse((name) => response.headers.get(name));
  log(`PAYMENT-RESPONSE success=${receipt.success} transaction=${receipt.transaction} payer=${receipt.payer} network=${receipt.network}`);
  if (receipt.transaction) log(`hashscan ${hashscanLink(receipt.transaction)}`);
  return receipt;
}

function answerText(body: string): string {
  try {
    const content = (JSON.parse(body) as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
  } catch {
    // not JSON: fall through to the raw body
  }
  return `(not a chat completion, raw body) ${body}`;
}

async function main(): Promise<number> {
  const gateway = (optionalEnv("PROVIDER_GATEWAY_URL") ?? DEFAULT_GATEWAY).replace(/\/+$/, "");
  const cap = positiveInteger("MAX_PAY_TINYBARS", optionalEnv("MAX_PAY_TINYBARS") ?? DEFAULT_MAX_PAY_TINYBARS.toString());
  const maxTokens = positiveInteger("max tokens", args["max-tokens"] ?? optionalEnv("PAY_GATEWAY_MAX_TOKENS") ?? String(DEFAULT_MAX_TOKENS));
  const prompt = args.prompt ?? optionalEnv("PAY_GATEWAY_PROMPT") ?? DEFAULT_PROMPT;
  const payer = await operator();
  log(`gateway ${gateway}, payer ${payer.id}, cap ${cap} tinybars`);

  const model = args.model ?? optionalEnv("PAY_GATEWAY_MODEL") ?? (await firstModel(gateway));
  // Built once: the price depends on the body, so the paid retry sends these exact bytes.
  const body = JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: Number(maxTokens) });
  log(`model ${model}, max_tokens ${maxTokens}, body ${body.length} bytes`);

  // 1. Unpaid request: the price.
  const unpaid = await postChat(gateway, body);
  const unpaidText = await unpaid.text();
  if (unpaid.status !== 402) {
    printFailure("unpaid request (expected 402)", unpaid, unpaidText);
    return 1;
  }
  let unpaidBody: unknown;
  try {
    unpaidBody = JSON.parse(unpaidText);
  } catch {
    unpaidBody = undefined;
  }
  let signedAtMs: number | undefined;
  const baseSigner = createClientHederaSigner(payer.id, payer.key, { network: NETWORK });
  const signer: ClientHederaSigner = {
    ...baseSigner,
    createPartiallySignedTransferTransaction: (requirements) => {
      signedAtMs ??= Date.now();
      return baseSigner.createPartiallySignedTransferTransaction(requirements);
    },
  };
  const probe = new x402HTTPClient(new x402Client());
  const offered: PaymentRequired = probe.getPaymentRequiredResponse((name) => unpaid.headers.get(name), unpaidBody);
  log(`402 x402Version=${offered.x402Version} error=${offered.error ?? "(none)"} resource=${offered.resource?.url}`);
  log(`offered ${JSON.stringify(offered.accepts, null, 2)}`);
  if (offered.x402Version !== 2 || offered.accepts.length !== 1) {
    log(`REFUSED: expected x402Version 2 with exactly one offer`);
    return 1;
  }
  const offer = offered.accepts[0];
  const reason = refusal(offer, cap, payer.id);
  if (reason) {
    log(`REFUSED to pay: ${reason}`);
    return 1;
  }
  log(`paying ${offer.amount} tinybars to ${offer.payTo}, fee payer ${String(offer.extra.feePayer)}`);

  // 2. Sign exactly the vetted offer. The spend control allows only its asset, up to its amount.
  const httpClient = new x402HTTPClient(
    x402Client.fromConfig({
      schemes: [{ network: NETWORK, client: new ExactHederaScheme(signer) }],
      spendControls: { allowedAssets: [{ network: NETWORK, asset: offer.asset, maxAmountPerPayment: offer.amount }] },
    }),
  );
  const paymentPayload = await httpClient.createPaymentPayload({ ...offered, accepts: [offer] });
  const transaction = paymentPayload.payload.transaction;
  // The gateway's DecodePayload/Matches are strict; check what it will check before spending.
  if (paymentPayload.x402Version !== 2 || !isDeepStrictEqual(paymentPayload.accepted, offer)) {
    log("REFUSED: the library's payload does not carry x402Version 2 and the offer unchanged");
    return 1;
  }
  if (typeof transaction !== "string" || Buffer.from(transaction, "base64").toString("base64") !== transaction) {
    log("REFUSED: payload.transaction is not canonical standard Base64");
    return 1;
  }
  const builtTxId = Transaction.fromBytes(Buffer.from(transaction, "base64")).transactionId?.toString();
  const paymentHeaders = httpClient.encodePaymentSignatureHeader(paymentPayload);
  log(`built transaction ${builtTxId}; PAYMENT-SIGNATURE is ${paymentHeaders["PAYMENT-SIGNATURE"]?.length ?? 0} characters`);

  // 3. Paid request, same body bytes.
  const sentMs = Date.now();
  const paid = await postChat(gateway, body, paymentHeaders, PAID_REQUEST_TIMEOUT_MS);
  const paidText = await paid.text();
  const answeredMs = Date.now();
  if (paid.status !== 200) {
    printFailure("paid request", paid, paidText);
    return 1;
  }
  log(`paid request: HTTP 200 after ${answeredMs - sentMs} ms`);
  const receipt = printReceipt(paid);
  log(`answer: ${answerText(paidText)}`);
  if (!receipt?.success || !receipt.transaction) {
    log("FAILED: 200 without a successful PAYMENT-RESPONSE");
    return 1;
  }
  let failed = false;
  if (builtTxId && receipt.transaction !== builtTxId) {
    log(`WARNING: PAYMENT-RESPONSE names ${receipt.transaction}, the signed transaction was ${builtTxId}`);
    failed = true;
  }

  // 4. Independent Mirror Node check.
  const record = await confirmOnMirror(LABEL, receipt.transaction);
  const credited = record.transfers
    .filter((transfer) => transfer.account === offer.payTo)
    .reduce((sum, transfer) => sum + BigInt(transfer.amount), 0n);
  const creditedOk = credited === BigInt(offer.amount);
  log(`payee ${offer.payTo} credited ${credited} tinybars, offered ${offer.amount}: ${creditedOk ? "OK" : "MISMATCH"}`);
  failed ||= !creditedOk;

  const validStartMs = ledgerTimestampToMs(record.valid_start_timestamp);
  const consensusMs = ledgerTimestampToMs(record.consensus_timestamp);
  const iso = (ms: number) => new Date(ms).toISOString();
  log(`timeline ${JSON.stringify({
    validStart: iso(validStartMs),
    firstSignature: signedAtMs === undefined ? undefined : iso(signedAtMs),
    paidRequestSent: iso(sentMs),
    consensus: `${iso(consensusMs)} (${record.consensus_timestamp})`,
    answerReceived: iso(answeredMs),
    mirrorSeenHere: iso(record.observedAtMs),
    validStartBackdateMs: signedAtMs === undefined ? undefined : Math.round(signedAtMs - validStartMs),
    sentToConsensusMs: Math.round(consensusMs - sentMs),
    consensusToAnswerMs: Math.round(answeredMs - consensusMs),
    sentToAnswerMs: answeredMs - sentMs,
  }, null, 2)}`);

  // 5. Replay the same payment.
  if (args["no-replay"]) {
    log("replay step skipped (--no-replay)");
  } else {
    const replay = await postChat(gateway, body, paymentHeaders, PAID_REQUEST_TIMEOUT_MS);
    const replayText = await replay.text();
    let code: unknown;
    try {
      code = (JSON.parse(replayText) as { error?: { code?: unknown } }).error?.code;
    } catch {
      code = undefined;
    }
    if (replay.status === 409 && code === "payment_replayed") {
      log(`replay REFUSED as expected: HTTP 409 ${code}, no answer served`);
    } else if (replay.status === 200) {
      log(`replay WAS SERVED: HTTP 200, the gateway answered twice for one payment`);
      printReceipt(replay);
      log(`replay answer: ${answerText(replayText)}`);
      failed = true;
    } else {
      printFailure("replay refused, but not with 409 payment_replayed", replay, replayText);
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  log(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

// One provider gateway over x402: read the price of a request from its 402,
// then pay for it in testnet HBAR or USDC, whichever the gateway asks for, and
// return the model's answer.

import type { PrivateKey } from "@hiero-ledger/sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

export const NETWORK = "hedera:testnet";

/** An asset this server can pay in; amounts are in its smallest unit. */
export type Asset = { id: string; symbol: string; decimals: number };

export const HBAR: Asset = { id: "0.0.0", symbol: "HBAR", decimals: 8 };
// Circle's USDC on Hedera testnet.
export const USDC: Asset = { id: "0.0.429274", symbol: "USDC", decimals: 6 };
export const ASSETS = [HBAR, USDC];

const QUOTE_TIMEOUT_MS = 20_000;
// Verify + model + settle + Mirror Node wait on the gateway's side.
const PAID_TIMEOUT_MS = 180_000;

// Gateway codes sent after a settle was attempted: the payment may have been taken.
const AFTER_SETTLE = new Set(["settlement_failed", "transaction_rejected", "payment_unconfirmed", "payment_replayed"]);

export class GatewayError extends Error {
  /** True when money may have moved: the answer was withheld after a settle, or the paid request got no answer. */
  maybeCharged: boolean;
  transaction: string | undefined;

  constructor(message: string, maybeCharged = false, transaction?: string) {
    super(message);
    this.maybeCharged = maybeCharged;
    this.transaction = transaction;
  }
}

export type Payer = { id: string; key: PrivateKey };

export type Quote = { required: PaymentRequired; offer: PaymentRequirements; asset: Asset; amount: bigint };

export type Answer = { text: string; transaction: string; cutByLimit: boolean };

export function chatBody(model: string, prompt: string, maxTokens: number): string {
  return JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorCode(text: string): string | undefined {
  const code = (parseJson(text) as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof code === "string" ? code : undefined;
}

function describe(status: number, text: string): string {
  const error = (parseJson(text) as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  if (error && (typeof error.code === "string" || typeof error.message === "string")) {
    return `HTTP ${status} ${String(error.code ?? "")}: ${String(error.message ?? "")}`.trim();
  }
  return `HTTP ${status}: ${text.slice(0, 300)}`;
}

function receiptTransaction(response: Response): string | undefined {
  if (!response.headers.get("PAYMENT-RESPONSE")) return undefined;
  try {
    return new x402HTTPClient(new x402Client()).getPaymentSettleResponse((name) => response.headers.get(name)).transaction;
  } catch {
    return undefined;
  }
}

function post(gateway: string, body: string, headers: Record<string, string>, timeoutMs: number): Promise<Response> {
  return fetch(`${gateway}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function listModels(gateway: string): Promise<string[]> {
  const response = await fetch(`${gateway}/v1/models`, { signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS) });
  const text = await response.text();
  if (!response.ok) throw new GatewayError(`GET /v1/models: ${describe(response.status, text)}`);
  const data = (parseJson(text) as { data?: { id?: unknown }[] } | undefined)?.data ?? [];
  return data.map((model) => model.id).filter((id): id is string => typeof id === "string");
}

/** The unpaid request: the gateway answers 402 with the price. Nothing is paid. */
export async function quote(gateway: string, body: string): Promise<Quote> {
  const response = await post(gateway, body, {}, QUOTE_TIMEOUT_MS);
  const text = await response.text();
  if (response.status !== 402) throw new GatewayError(describe(response.status, text));
  const required = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((name) => response.headers.get(name), parseJson(text));
  const offer = required.accepts.find((entry) => entry.scheme === "exact" && entry.network === NETWORK && ASSETS.some((asset) => asset.id === entry.asset));
  const asset = ASSETS.find((known) => known.id === offer?.asset);
  if (required.x402Version !== 2 || !offer || !asset || !/^[1-9]\d*$/.test(offer.amount) || typeof offer.extra?.feePayer !== "string") {
    throw new GatewayError("the gateway offers no x402 v2 payment in HBAR or USDC on Hedera testnet");
  }
  return { required, offer, asset, amount: BigInt(offer.amount) };
}

/** Signs exactly the quoted offer and sends the same body bytes with it. */
export async function pay(gateway: string, body: string, quoted: Quote, payer: Payer): Promise<Answer> {
  if (quoted.offer.payTo === payer.id) throw new GatewayError(`the gateway asks to be paid by its own payee ${payer.id}`);
  const client = new x402HTTPClient(
    x402Client.fromConfig({
      schemes: [{ network: NETWORK, client: new ExactHederaScheme(createClientHederaSigner(payer.id, payer.key, { network: NETWORK })) }],
      spendControls: { allowedAssets: [{ network: NETWORK, asset: quoted.asset.id, maxAmountPerPayment: quoted.offer.amount }] },
    }),
  );
  const payload = await client.createPaymentPayload({ ...quoted.required, accepts: [quoted.offer] });
  let response: Response;
  let text: string;
  try {
    response = await post(gateway, body, client.encodePaymentSignatureHeader(payload), PAID_TIMEOUT_MS);
    text = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new GatewayError(`no answer to the paid request (${reason})`, true);
  }
  const transaction = receiptTransaction(response);
  if (response.status !== 200) {
    const maybeCharged = transaction !== undefined || AFTER_SETTLE.has(errorCode(text) ?? "");
    throw new GatewayError(describe(response.status, text), maybeCharged, transaction);
  }
  if (!transaction) throw new GatewayError("HTTP 200 without a PAYMENT-RESPONSE receipt", true);
  const choice = (parseJson(text) as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] } | undefined)?.choices?.[0];
  if (typeof choice?.message?.content !== "string") throw new GatewayError("the paid answer is not a chat completion", true, transaction);
  return { text: choice.message.content, transaction, cutByLimit: choice.finish_reason === "length" };
}

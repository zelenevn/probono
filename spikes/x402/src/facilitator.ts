import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { NETWORK, optionalEnv } from "./env.js";

export const HOSTED_FACILITATORS = [
  { name: "blocky402", url: "https://api.testnet.blocky402.com" },
  { name: "x402.org", url: "https://x402.org/facilitator" },
  { name: "launa", url: "https://testnet.facilitator.launa.dev" },
] as const;

export type SupportedKind = {
  x402Version: number;
  scheme: string;
  network: string;
  extra?: Record<string, unknown>;
};

export type HttpExchange = { status: number; body: unknown; text: string };

export async function fetchSupported(url: string): Promise<{ kinds: SupportedKind[]; raw: unknown }> {
  const response = await fetch(`${url}/supported`, { signal: AbortSignal.timeout(20_000) });
  const raw = (await response.json()) as { kinds?: SupportedKind[] };
  return { kinds: raw.kinds ?? [], raw };
}

export function hederaTestnetKind(kinds: SupportedKind[]): SupportedKind | undefined {
  return kinds.find((kind) => kind.x402Version === 2 && kind.scheme === "exact" && kind.network === NETWORK);
}

export async function chooseFacilitator(): Promise<{ url: string; feePayer: string }> {
  const configured = optionalEnv("X402_FACILITATOR_URL");
  const candidates = configured ? [{ name: "configured", url: configured }] : HOSTED_FACILITATORS;
  for (const candidate of candidates) {
    const kind = hederaTestnetKind((await fetchSupported(candidate.url)).kinds);
    const feePayer = kind?.extra?.feePayer;
    if (typeof feePayer === "string") {
      return { url: candidate.url.replace(/\/+$/, ""), feePayer };
    }
  }
  throw new Error("No facilitator lists hedera:testnet");
}

async function post(url: string, body: unknown): Promise<HttpExchange> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, text };
}

export function postVerify(url: string, paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements) {
  return post(`${url}/verify`, { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
}

export function postSettle(url: string, paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements) {
  return post(`${url}/settle`, { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
}

export function exactRequirements(args: {
  asset: string;
  amount: bigint;
  payTo: string;
  feePayer: string;
}): PaymentRequirements {
  return {
    scheme: "exact",
    network: NETWORK,
    asset: args.asset,
    amount: args.amount.toString(),
    payTo: args.payTo,
    maxTimeoutSeconds: 60,
    extra: { feePayer: args.feePayer },
  };
}

export function paymentPayloadFor(requirements: PaymentRequirements, transactionBase64: string): PaymentPayload {
  return {
    x402Version: 2,
    resource: { url: "spike://direct", description: "x402 spike direct payment", mimeType: "application/json" },
    accepted: requirements,
    payload: { transaction: transactionBase64 },
  };
}

import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { ClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { NETWORK } from "./env.js";
import { confirmOnMirror } from "./mirror.js";
import { startStubServer } from "./stub-server.js";
import { buildTimeline } from "./timeline.js";

const X402_HEADER = /payment|x402/i;

function x402HeaderNames(headers: Headers): string[] {
  return [...headers.keys()].filter((name) => X402_HEADER.test(name));
}

export async function payThroughStubServer(args: {
  label: string;
  facilitatorUrl: string;
  payTo: string;
  asset: string;
  amount: bigint;
  signer: ClientHederaSigner;
}): Promise<{ transactionId: string; elapsedMs: number }> {
  const stub = await startStubServer(args);
  let firstSignatureMs: number | undefined;
  const timedSigner: ClientHederaSigner = {
    ...args.signer,
    createPartiallySignedTransferTransaction: (requirements) => {
      firstSignatureMs ??= Date.now();
      return args.signer.createPartiallySignedTransferTransaction(requirements);
    },
  };
  try {
    const client = x402Client.fromConfig({
      schemes: [{ network: NETWORK, client: new ExactHederaScheme(timedSigner) }],
      spendControls: {
        allowedAssets: [{ network: NETWORK, asset: args.asset, maxAmountPerPayment: args.amount.toString() }],
      },
    });
    const httpClient = new x402HTTPClient(client);

    const unpaid = await fetch(stub.url);
    const unpaidBody = await unpaid.json().catch(() => undefined);
    console.log(`[${args.label}] first response ${unpaid.status}, x402 headers: ${x402HeaderNames(unpaid.headers).join(", ")}`);
    if (unpaid.status !== 402) {
      throw new Error(`expected 402, got ${unpaid.status}`);
    }
    const paymentRequired = httpClient.getPaymentRequiredResponse((name) => unpaid.headers.get(name), unpaidBody);
    console.log(`[${args.label}] requirements ${JSON.stringify(paymentRequired.accepts)}`);

    const started = performance.now();
    const paymentPayload = await httpClient.createPaymentPayload(paymentRequired);
    const paymentHeaders = httpClient.encodePaymentSignatureHeader(paymentPayload);
    console.log(`[${args.label}] client sends headers: ${Object.keys(paymentHeaders).join(", ")}`);
    const paid = await fetch(stub.url, { headers: paymentHeaders });
    const elapsedMs = performance.now() - started;
    const paidBody = await paid.text();
    console.log(`[${args.label}] second response ${paid.status}, x402 headers: ${x402HeaderNames(paid.headers).join(", ")}`);
    console.log(`[${args.label}] body ${paidBody}`);
    console.log(`[${args.label}] server wire log ${JSON.stringify(stub.wire)}`);
    if (paid.status !== 200) {
      throw new Error(`paid request failed with ${paid.status}: ${paidBody}`);
    }
    const settlement = httpClient.getPaymentSettleResponse((name) => paid.headers.get(name));
    console.log(`[${args.label}] settle response ${JSON.stringify(settlement)}`);
    console.log(`[${args.label}] payload to response ${elapsedMs.toFixed(0)} ms`);
    await confirmOnMirror(args.label, settlement.transaction);
    const served = stub.settlements.find((record) => record.transactionId === settlement.transaction);
    if (served && firstSignatureMs !== undefined) {
      const timeline = buildTimeline({
        validStart: served.validStartTimestamp,
        firstSignatureMs,
        settleResponseMs: served.settleResponseMs,
        consensusTimestamp: served.consensusTimestamp,
        mirrorConfirmedMs: served.mirrorConfirmedMs,
      });
      console.log(`[${args.label}] provider timeline ${JSON.stringify({ ...timeline, answerServed: new Date(served.mirrorConfirmedMs).toISOString() }, null, 2)}`);
    }
    return { transactionId: settlement.transaction, elapsedMs };
  } finally {
    await stub.close();
  }
}

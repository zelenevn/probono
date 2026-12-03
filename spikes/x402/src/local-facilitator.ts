import { createServer } from "node:http";
import { Client } from "@hiero-ledger/sdk";
import { x402Facilitator } from "@x402/core/facilitator";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import {
  createHederaPreflightTransfer,
  createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature,
} from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/facilitator";
import { NETWORK, operator, optionalEnv } from "./env.js";

const port = Number(optionalEnv("LOCAL_FACILITATOR_PORT") ?? 4022);
const feePayer = await operator();

const facilitator = new x402Facilitator().register(
  NETWORK,
  new ExactHederaScheme({
    getAddresses: () => [feePayer.id],
    signAndSubmitTransaction: createHederaSignAndSubmitTransaction(() => Client.forTestnet(), feePayer.key),
    verifyPayerSignature: createHederaVerifyPayerSignature(),
    preflightTransfer: createHederaPreflightTransfer(),
  }),
);

type FacilitatorRequest = { paymentPayload: PaymentPayload; paymentRequirements: PaymentRequirements };

async function readJson(request: NodeJS.ReadableStream): Promise<FacilitatorRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as FacilitatorRequest;
}

const server = createServer(async (request, response) => {
  const reply = (status: number, body: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  };
  try {
    if (request.method === "GET" && request.url === "/supported") {
      return reply(200, facilitator.getSupported());
    }
    if (request.method === "POST" && request.url === "/verify") {
      const { paymentPayload, paymentRequirements } = await readJson(request);
      const result = await facilitator.verify(paymentPayload, paymentRequirements);
      console.log(`[local] verify ${JSON.stringify(result)}`);
      return reply(200, result);
    }
    if (request.method === "POST" && request.url === "/settle") {
      const { paymentPayload, paymentRequirements } = await readJson(request);
      const result = await facilitator.settle(paymentPayload, paymentRequirements);
      console.log(`[local] settle ${JSON.stringify(result)}`);
      return reply(200, result);
    }
    reply(404, { error: "not found" });
  } catch (error) {
    reply(500, { error: String(error) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[local] facilitator on http://127.0.0.1:${port} feePayer=${feePayer.id}`);
});

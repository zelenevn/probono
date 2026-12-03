import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer, type HTTPAdapter } from "@x402/core/server";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { NETWORK } from "./env.js";
import { waitForMirror } from "./mirror.js";

export type WireEntry = { direction: "request" | "response"; status?: number; headerNames: string[] };

export type SettlementRecord = {
  transactionId: string;
  settleResponseMs: number;
  mirrorConfirmedMs: number;
  consensusTimestamp: string;
  validStartTimestamp: string;
  mirrorResult: string;
};

export type StubServer = { url: string; wire: WireEntry[]; settlements: SettlementRecord[]; close: () => Promise<void> };

const X402_HEADER = /payment|x402/i;

function adapterFor(request: IncomingMessage, url: URL): HTTPAdapter {
  return {
    getHeader: (name) => {
      const value = request.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    },
    getMethod: () => request.method ?? "GET",
    getPath: () => url.pathname,
    getUrl: () => url.toString(),
    getAcceptHeader: () => request.headers.accept ?? "",
    getUserAgent: () => request.headers["user-agent"] ?? "",
  };
}

function send(response: ServerResponse, status: number, headers: Record<string, string>, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(typeof body === "string" ? body : JSON.stringify(body ?? {}));
}

export async function startStubServer(args: {
  facilitatorUrl: string;
  payTo: string;
  asset: string;
  amount: bigint;
}): Promise<StubServer> {
  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: args.facilitatorUrl }));
  resourceServer.register(NETWORK, new ExactHederaScheme());
  const httpServer = new x402HTTPResourceServer(resourceServer, {
    "GET /inference": {
      accepts: {
        scheme: "exact",
        network: NETWORK,
        payTo: args.payTo,
        price: { amount: args.amount.toString(), asset: args.asset },
        maxTimeoutSeconds: 60,
      },
      description: "Stub model inference",
      mimeType: "application/json",
    },
  });
  await httpServer.initialize();

  const wire: WireEntry[] = [];
  const settlements: SettlementRecord[] = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    wire.push({ direction: "request", headerNames: Object.keys(request.headers).filter((name) => X402_HEADER.test(name)) });
    const adapter = adapterFor(request, url);
    const result = await httpServer.processHTTPRequest({ adapter, path: url.pathname, method: adapter.getMethod() });
    if (result.type === "no-payment-required") {
      send(response, 404, {}, { error: "not found" });
      return;
    }
    if (result.type === "payment-error") {
      const { status, headers, body } = result.response;
      wire.push({ direction: "response", status, headerNames: Object.keys(headers) });
      send(response, status, headers, body);
      return;
    }
    const settlement = await httpServer.processSettlement(
      result.paymentPayload,
      result.paymentRequirements,
      result.declaredExtensions,
      { request: { adapter, path: url.pathname, method: adapter.getMethod() } },
    );
    if (!settlement.success) {
      const { status, headers, body } = settlement.response;
      wire.push({ direction: "response", status, headerNames: Object.keys(headers) });
      send(response, status, headers, body);
      return;
    }
    const settleResponseMs = Date.now();
    const confirmation = await waitForMirror(settlement.transaction);
    settlements.push({
      transactionId: settlement.transaction,
      settleResponseMs,
      mirrorConfirmedMs: confirmation.observedAtMs,
      consensusTimestamp: confirmation.consensus_timestamp,
      validStartTimestamp: confirmation.valid_start_timestamp,
      mirrorResult: confirmation.result,
    });
    if (confirmation.result !== "SUCCESS") {
      wire.push({ direction: "response", status: 502, headerNames: [] });
      send(response, 502, {}, { error: `payment not confirmed: ${confirmation.result}` });
      return;
    }
    wire.push({ direction: "response", status: 200, headerNames: Object.keys(settlement.headers) });
    send(response, 200, settlement.headers, { completion: "stub inference result", transaction: settlement.transaction });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/inference`,
    wire,
    settlements,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

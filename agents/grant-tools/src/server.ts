// MCP server for a lab's agent. It lists the models one provider gateway sells,
// with their prices, and buys answers from them in testnet HBAR from the lab's
// own account, within a per-call limit and a budget for this process's life.
// It signs every payment itself, so it runs where the lab's key is: on the
// lab's machine, started by the Claude Code plugin over stdio.
//
//   node src/server.ts --stdio   (the plugin runs the bundle: plugin/dist/probono-mcp.mjs --stdio)
//   npm start                    (Streamable HTTP for local tests; reads .env in this folder)
//
// Environment:
//   AGENT_ACCOUNT_ID, AGENT_ACCOUNT_KEY   the lab's account, the payer (required; DER or raw hex key)
//   PROVIDER_GATEWAY_URL                  default https://api.fluffyliberta.com
//   AGENT_MAX_PER_CALL_HBAR               or AGENT_MAX_PER_CALL_TINYBARS; default 0.2 HBAR
//   AGENT_BUDGET_HBAR                     or AGENT_BUDGET_TINYBARS; default 2 HBAR, spent since start
//   HEDERA_NETWORK                        testnet or unset
//   HTTP mode only:
//   AGENT_MCP_TOKEN                       clients send "Authorization: Bearer <token>" (required)
//   AGENT_MCP_HOST, AGENT_MCP_PORT        default 127.0.0.1, 8090; the endpoint is /mcp
//
// The key is never printed. Spending is kept in memory and starts at zero on restart.
// In stdio mode stdout carries the protocol, so logs go to stderr.

import { timingSafeEqual } from "node:crypto";
import { AccountId, PrivateKey } from "@hiero-ledger/sdk";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { chatBody, GatewayError, listModels, type Payer, pay, quote } from "./gateway.ts";

const MIRROR_URL = "https://testnet.mirrornode.hedera.com";
const PRICE_POINTS = [256, 1024, 4096];
const DEFAULT_MAX_TOKENS = 1024;
const MAX_ANSWER_CHARS = 12_000;

function instructions(gatewayHost: string): string {
  return `Probono is where this lab buys AI inference: stronger AI models sold by Probono providers (the provider gateway at ${gatewayHost}), paid per question from the lab's Hedera account.
When the user asks where or how to buy inference, which AI models are available or what they cost, mentions Probono or ${gatewayHost}, or a task needs a stronger model, use these tools rather than a web search:
- list_models: the models on sale and the price of one question at each answer length. Free.
- ask: send one task to one model and get its answer. Costs money. The model sees only your prompt, so put all the context it needs in it.
- budget: how much is spent and how much is left. Free.
Split big work into focused questions. Use the smallest max_tokens that fits the answer you need.`;
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value || value.includes("xxxxx")) {
    throw new Error(`Missing environment variable ${name}; with the Claude Code plugin, set it with /plugin configure probono@probono`);
  }
  return value;
}

/** Reads <prefix>_HBAR (decimal HBAR, as the plugin settings give it) or <prefix>_TINYBARS. */
function limit(prefix: string, fallback: bigint): bigint {
  const inHbar = process.env[`${prefix}_HBAR`]?.trim();
  if (inHbar) {
    const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(inHbar);
    const amount = match ? BigInt(match[1]) * 100_000_000n + BigInt((match[2] ?? "").padEnd(8, "0")) : 0n;
    if (amount <= 0n) throw new Error(`${prefix}_HBAR must be a positive amount of HBAR, like 0.2`);
    return amount;
  }
  const text = process.env[`${prefix}_TINYBARS`]?.trim();
  if (!text) return fallback;
  if (!/^[1-9]\d*$/.test(text)) throw new Error(`${prefix}_TINYBARS must be a positive integer of tinybars`);
  return BigInt(text);
}

async function loadPayer(): Promise<Payer> {
  const id = AccountId.fromString(requireEnv("AGENT_ACCOUNT_ID")).toString();
  const keyText = requireEnv("AGENT_ACCOUNT_KEY").replace(/^0x/, "");
  if (keyText.startsWith("30")) return { id, key: PrivateKey.fromStringDer(keyText) };
  const account = (await (await fetch(`${MIRROR_URL}/api/v1/accounts/${id}`)).json()) as { key?: { _type?: string } };
  const key = account.key?._type === "ECDSA_SECP256K1" ? PrivateKey.fromStringECDSA(keyText) : PrivateKey.fromStringED25519(keyText);
  return { id, key };
}

function hbar(amount: bigint): string {
  const whole = amount / 100_000_000n;
  const fraction = (amount % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""} HBAR`;
}

function hashscan(transaction: string): string {
  const [account, validStart] = transaction.split("@");
  return `https://hashscan.io/testnet/transaction/${account}-${validStart.replace(".", "-")}`;
}

const stdio = process.argv.includes("--stdio");
const log = (fields: Record<string, unknown>) =>
  (stdio ? console.error : console.log)(JSON.stringify({ time: new Date().toISOString(), ...fields }));

const network = process.env.HEDERA_NETWORK ?? "testnet";
if (network !== "testnet") throw new Error(`Refusing to run: HEDERA_NETWORK is "${network}", only testnet is allowed`);
// Empty counts as unset: the plugin passes "" for a setting the user left blank.
const gateway = (process.env.PROVIDER_GATEWAY_URL?.trim() || "https://api.fluffyliberta.com").replace(/\/+$/, "");
const gatewayHost = new URL(gateway).host;
const maxPerCall = limit("AGENT_MAX_PER_CALL", 20_000_000n);
const budget = limit("AGENT_BUDGET", 200_000_000n);
const payer = await loadPayer();

// Money promised to calls in progress is held so that parallel calls cannot overspend together.
let spent = 0n;
let held = 0n;

function budgetLine(): string {
  return `Budget left: ${hbar(budget - spent - held)} of ${hbar(budget)}; at most ${hbar(maxPerCall)} per question.`;
}

const text = (body: string, isError = false) => ({ content: [{ type: "text" as const, text: body }], isError });

async function listModelsTool() {
  const models = await listModels(gateway);
  if (models.length === 0) return text(`The provider at ${gateway} sells no models right now.`, true);
  const lines = await Promise.all(
    models.map(async (model) => {
      const prices = await Promise.all(
        PRICE_POINTS.map(async (maxTokens) => {
          try {
            return `up to ${maxTokens} tokens ${hbar((await quote(gateway, chatBody(model, "price check", maxTokens))).amount)}`;
          } catch {
            return `up to ${maxTokens} tokens not sold`;
          }
        }),
      );
      return `- ${model}: ${prices.join("; ")}`;
    }),
  );
  return text([`Models at ${gateway}:`, ...lines, budgetLine()].join("\n"));
}

async function askTool(model: string, prompt: string, maxTokens: number) {
  const body = chatBody(model, prompt, maxTokens);
  let quoted: Awaited<ReturnType<typeof quote>>;
  try {
    quoted = await quote(gateway, body);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log({ tool: "ask", model, max_tokens: maxTokens, outcome: "refused", reason });
    return text(`The provider refused the question before any payment: ${reason}. Check the model name with list_models, or lower max_tokens.`, true);
  }
  const amount = quoted.amount;
  if (amount > maxPerCall) {
    return text(`Not paid: this question costs ${hbar(amount)}, above the limit of ${hbar(maxPerCall)} per question. Lower max_tokens or pick a cheaper model.`, true);
  }
  if (spent + held + amount > budget) {
    return text(`Not paid: this question costs ${hbar(amount)} and the budget has only ${hbar(budget - spent - held)} left.`, true);
  }
  held += amount;
  let answer: Awaited<ReturnType<typeof pay>>;
  try {
    answer = await pay(gateway, body, quoted, payer);
  } catch (error) {
    held -= amount;
    const failure = error instanceof GatewayError ? error : new GatewayError(error instanceof Error ? error.message : String(error));
    if (failure.maybeCharged) spent += amount;
    log({ tool: "ask", model, max_tokens: maxTokens, outcome: "failed", amount: amount.toString(), maybe_charged: failure.maybeCharged, transaction: failure.transaction, reason: failure.message });
    const money = failure.maybeCharged
      ? ` The payment of ${hbar(amount)} may have been taken${failure.transaction ? `: ${hashscan(failure.transaction)}` : ""}. Do not repeat this question without telling the user.`
      : " Nothing was paid; you may try again.";
    return text(`The question failed: ${failure.message}.${money}\n${budgetLine()}`, true);
  }
  held -= amount;
  spent += amount;
  log({ tool: "ask", model, max_tokens: maxTokens, outcome: "paid", amount: amount.toString(), transaction: answer.transaction });
  const shown = answer.text.trim() === ""
    ? "[The model returned no text.]"
    : answer.text.length > MAX_ANSWER_CHARS
      ? `${answer.text.slice(0, MAX_ANSWER_CHARS)}\n[cut: ${answer.text.length - MAX_ANSWER_CHARS} more characters]`
      : answer.text;
  const cut = answer.cutByLimit ? `\n[The answer hit max_tokens ${maxTokens} and stops mid-way. Ask again with a larger max_tokens if you need the rest.]` : "";
  return text(`${shown}${cut}\n\n---\nPaid ${hbar(amount)} to ${quoted.offer.payTo} for ${model}, up to ${maxTokens} tokens. Transaction: ${hashscan(answer.transaction)}\n${budgetLine()}`);
}

async function budgetTool() {
  let balance = "unknown";
  try {
    const account = (await (await fetch(`${MIRROR_URL}/api/v1/accounts/${payer.id}?transactions=false`, { signal: AbortSignal.timeout(10_000) })).json()) as { balance?: { balance?: number } };
    if (typeof account.balance?.balance === "number") balance = hbar(BigInt(account.balance.balance));
  } catch {
    // keep "unknown"
  }
  return text(`Spent since start: ${hbar(spent)}${held > 0n ? ` (${hbar(held)} in calls now running)` : ""}.\n${budgetLine()}\nLab account ${payer.id} holds ${balance} (Mirror Node, may lag a few seconds).`);
}

function buildServer(): McpServer {
  const server = new McpServer({ name: "probono", version: "0.2.1" }, { instructions: instructions(gatewayHost) });
  server.registerTool(
    "list_models",
    {
      description: `Where to buy AI inference: the models sold by Probono providers at ${gatewayHost}, with the price of one question at each answer length. Use it when the user asks where or how to buy inference, which models are available or what they cost. Free.`,
      annotations: { readOnlyHint: true },
    },
    () => listModelsTool(),
  );
  server.registerTool(
    "ask",
    {
      description: "Buy inference: send one task to a model from list_models and get its answer. Costs money from the lab's account; the price is shown by list_models.",
      inputSchema: {
        model: z.string().min(1).describe("Model id from list_models"),
        prompt: z.string().min(1).describe("The whole task. The model sees nothing else, so include every fact it needs."),
        max_tokens: z.number().int().positive().optional().describe(`Longest answer to pay for, in tokens. Default ${DEFAULT_MAX_TOKENS}. The price depends on it.`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ model, prompt, max_tokens }) => askTool(model, prompt, max_tokens ?? DEFAULT_MAX_TOKENS),
  );
  server.registerTool(
    "budget",
    { description: "Show how much has been spent, how much is left, and the lab account's balance. Free.", annotations: { readOnlyHint: true } },
    () => budgetTool(),
  );
  return server;
}

function serveHttp(): void {
  const token = Buffer.from(requireEnv("AGENT_MCP_TOKEN"));
  const host = process.env.AGENT_MCP_HOST ?? "127.0.0.1";
  const port = Number(process.env.AGENT_MCP_PORT ?? 8090);

  function requireToken(request: Request, response: Response, next: NextFunction): void {
    const header = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.concat([Buffer.from("Bearer "), token]);
    if (header.length === expected.length && timingSafeEqual(header, expected)) return next();
    response.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
  }

  const app = createMcpExpressApp({ host });
  app.post("/mcp", requireToken, async (request: Request, response: Response) => {
    // Stateless: a fresh server and transport per request; spending is shared above.
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  });
  const notAllowed = (_request: Request, response: Response) =>
    response.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  app.listen(port, host, () => {
    log({ msg: "listening", url: `http://${host}:${port}/mcp`, gateway, payer: payer.id, max_per_call: maxPerCall.toString(), budget: budget.toString() });
  });
}

if (stdio) {
  await buildServer().connect(new StdioServerTransport());
  log({ msg: "serving over stdio", gateway, payer: payer.id, max_per_call: maxPerCall.toString(), budget: budget.toString() });
} else {
  serveHttp();
}

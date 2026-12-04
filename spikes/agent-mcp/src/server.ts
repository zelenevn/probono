// MCP server for a lab's agent. It lists the models one provider gateway sells,
// with their prices, and buys answers from them from the lab's own account, in
// testnet HBAR or USDC as the gateway asks, within a per-call limit and a
// budget for this process's life, each set per asset.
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
//   AGENT_MAX_PER_CALL_USDC               default 0.1 USDC, for a gateway that charges USDC
//   AGENT_BUDGET_USDC                     default 1 USDC, spent since start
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
import { type Asset, ASSETS, chatBody, GatewayError, HBAR, listModels, type Payer, pay, quote, USDC } from "./gateway.ts";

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

/** Reads <prefix>_<SYMBOL> (a decimal amount, as the plugin settings give it); for HBAR also <prefix>_TINYBARS. */
function limit(prefix: string, asset: Asset, fallback: bigint): bigint {
  const name = `${prefix}_${asset.symbol}`;
  const decimal = process.env[name]?.trim();
  if (decimal) {
    const match = new RegExp(`^(\\d+)(?:\\.(\\d{1,${asset.decimals}}))?$`).exec(decimal);
    const amount = match ? BigInt(match[1]) * 10n ** BigInt(asset.decimals) + BigInt((match[2] ?? "").padEnd(asset.decimals, "0")) : 0n;
    if (amount <= 0n) throw new Error(`${name} must be a positive amount of ${asset.symbol}, like 0.2`);
    return amount;
  }
  const text = asset === HBAR ? process.env[`${prefix}_TINYBARS`]?.trim() : undefined;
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

function money(amount: bigint, asset: Asset): string {
  const unit = 10n ** BigInt(asset.decimals);
  const fraction = (amount % unit).toString().padStart(asset.decimals, "0").replace(/0+$/, "");
  return `${amount / unit}${fraction ? `.${fraction}` : ""} ${asset.symbol}`;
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
// Limits and spending are kept per asset. Money promised to calls in progress
// is held so that parallel calls cannot overspend together.
const purses = new Map(
  [
    { asset: HBAR, maxPerCall: limit("AGENT_MAX_PER_CALL", HBAR, 20_000_000n), budget: limit("AGENT_BUDGET", HBAR, 200_000_000n) },
    { asset: USDC, maxPerCall: limit("AGENT_MAX_PER_CALL", USDC, 100_000n), budget: limit("AGENT_BUDGET", USDC, 1_000_000n) },
  ].map((purse) => [purse.asset, { ...purse, spent: 0n, held: 0n }]),
);
const payer = await loadPayer();

function budgetLine(asset: Asset): string {
  const purse = purses.get(asset)!;
  return `Budget left: ${money(purse.budget - purse.spent - purse.held, asset)} of ${money(purse.budget, asset)}; at most ${money(purse.maxPerCall, asset)} per question.`;
}

const limits = () => Object.fromEntries([...purses.values()].map((purse) => [purse.asset.symbol, { max_per_call: purse.maxPerCall.toString(), budget: purse.budget.toString() }]));

const text = (body: string, isError = false) => ({ content: [{ type: "text" as const, text: body }], isError });

async function listModelsTool() {
  const models = await listModels(gateway);
  if (models.length === 0) return text(`The provider at ${gateway} sells no models right now.`, true);
  const charged = new Set<Asset>();
  const lines = await Promise.all(
    models.map(async (model) => {
      const prices = await Promise.all(
        PRICE_POINTS.map(async (maxTokens) => {
          try {
            const quoted = await quote(gateway, chatBody(model, "price check", maxTokens));
            charged.add(quoted.asset);
            return `up to ${maxTokens} tokens ${money(quoted.amount, quoted.asset)}`;
          } catch {
            return `up to ${maxTokens} tokens not sold`;
          }
        }),
      );
      return `- ${model}: ${prices.join("; ")}`;
    }),
  );
  return text([`Models at ${gateway}:`, ...lines, ...ASSETS.filter((asset) => charged.has(asset)).map(budgetLine)].join("\n"));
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
  const { amount, asset } = quoted;
  const purse = purses.get(asset)!;
  if (amount > purse.maxPerCall) {
    return text(`Not paid: this question costs ${money(amount, asset)}, above the limit of ${money(purse.maxPerCall, asset)} per question. Lower max_tokens or pick a cheaper model.`, true);
  }
  if (purse.spent + purse.held + amount > purse.budget) {
    return text(`Not paid: this question costs ${money(amount, asset)} and the budget has only ${money(purse.budget - purse.spent - purse.held, asset)} left.`, true);
  }
  purse.held += amount;
  let answer: Awaited<ReturnType<typeof pay>>;
  try {
    answer = await pay(gateway, body, quoted, payer);
  } catch (error) {
    purse.held -= amount;
    const failure = error instanceof GatewayError ? error : new GatewayError(error instanceof Error ? error.message : String(error));
    if (failure.maybeCharged) purse.spent += amount;
    log({ tool: "ask", model, max_tokens: maxTokens, outcome: "failed", amount: amount.toString(), asset: asset.symbol, maybe_charged: failure.maybeCharged, transaction: failure.transaction, reason: failure.message });
    const charge = failure.maybeCharged
      ? ` The payment of ${money(amount, asset)} may have been taken${failure.transaction ? `: ${hashscan(failure.transaction)}` : ""}. Do not repeat this question without telling the user.`
      : " Nothing was paid; you may try again.";
    return text(`The question failed: ${failure.message}.${charge}\n${budgetLine(asset)}`, true);
  }
  purse.held -= amount;
  purse.spent += amount;
  log({ tool: "ask", model, max_tokens: maxTokens, outcome: "paid", amount: amount.toString(), asset: asset.symbol, transaction: answer.transaction });
  const shown = answer.text.trim() === ""
    ? "[The model returned no text.]"
    : answer.text.length > MAX_ANSWER_CHARS
      ? `${answer.text.slice(0, MAX_ANSWER_CHARS)}\n[cut: ${answer.text.length - MAX_ANSWER_CHARS} more characters]`
      : answer.text;
  const cut = answer.cutByLimit ? `\n[The answer hit max_tokens ${maxTokens} and stops mid-way. Ask again with a larger max_tokens if you need the rest.]` : "";
  return text(`${shown}${cut}\n\n---\nPaid ${money(amount, asset)} to ${quoted.offer.payTo} for ${model}, up to ${maxTokens} tokens. Transaction: ${hashscan(answer.transaction)}\n${budgetLine(asset)}`);
}

async function budgetTool() {
  const balances = new Map<Asset, string>();
  try {
    const account = (await (await fetch(`${MIRROR_URL}/api/v1/accounts/${payer.id}?transactions=false`, { signal: AbortSignal.timeout(10_000) })).json()) as {
      balance?: { balance?: number; tokens?: { token_id?: string; balance?: number }[] };
    };
    if (typeof account.balance?.balance === "number") {
      balances.set(HBAR, money(BigInt(account.balance.balance), HBAR));
      // An account that never held the token has no entry for it.
      balances.set(USDC, money(BigInt(account.balance.tokens?.find((token) => token.token_id === USDC.id)?.balance ?? 0), USDC));
    }
  } catch {
    // keep "unknown"
  }
  const lines = ASSETS.map((asset) => {
    const purse = purses.get(asset)!;
    return `${asset.symbol}: spent since start ${money(purse.spent, asset)}${purse.held > 0n ? ` (${money(purse.held, asset)} in calls now running)` : ""}. ${budgetLine(asset)}`;
  });
  const holds = ASSETS.map((asset) => balances.get(asset) ?? `unknown ${asset.symbol}`).join(" and ");
  return text(`${lines.join("\n")}\nThe provider sets the asset; list_models shows which one it charges.\nLab account ${payer.id} holds ${holds} (Mirror Node, may lag a few seconds).`);
}

function buildServer(): McpServer {
  const server = new McpServer({ name: "probono", version: "0.3.0" }, { instructions: instructions(gatewayHost) });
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
    log({ msg: "listening", url: `http://${host}:${port}/mcp`, gateway, payer: payer.id, limits: limits() });
  });
}

if (stdio) {
  await buildServer().connect(new StdioServerTransport());
  log({ msg: "serving over stdio", gateway, payer: payer.id, limits: limits() });
} else {
  serveHttp();
}

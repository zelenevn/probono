// Calls the running server the way an MCP client would: lists the tools, then
// list_models, budget, and one paid ask unless --free.
//
//   npm run try [-- --free] [-- --model <id>] [-- --max-tokens <n>] [-- --prompt <text>]
//
// Reads AGENT_MCP_TOKEN, AGENT_MCP_HOST and AGENT_MCP_PORT from .env like the server;
// AGENT_MCP_URL, if set, points it at a deployed server instead.

import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const { values: args } = parseArgs({
  options: {
    free: { type: "boolean", default: false },
    model: { type: "string" },
    "max-tokens": { type: "string" },
    prompt: { type: "string", default: "In two sentences: why is the sky blue?" },
  },
});

const url = new URL(process.env.AGENT_MCP_URL ?? `http://${process.env.AGENT_MCP_HOST ?? "127.0.0.1"}:${process.env.AGENT_MCP_PORT ?? 8090}/mcp`);
const transport = new StreamableHTTPClientTransport(url, {
  requestInit: { headers: { Authorization: `Bearer ${process.env.AGENT_MCP_TOKEN ?? ""}` } },
});
const client = new Client({ name: "probono-try", version: "0.1.0" });
await client.connect(transport);

console.log(`instructions:\n${client.getInstructions()}\n`);
console.log(`tools: ${(await client.listTools()).tools.map((tool) => tool.name).join(", ")}\n`);

async function call(name: string, toolArgs: Record<string, unknown> = {}): Promise<string> {
  const result = await client.callTool({ name, arguments: toolArgs });
  const body = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? `[${part.type}]`).join("\n");
  console.log(`${name}${result.isError ? " (error)" : ""}:\n${body}\n`);
  return body;
}

const models = await call("list_models");
await call("budget");
if (!args.free) {
  const model = args.model ?? /^- ([^:]+):/m.exec(models)?.[1];
  if (!model) throw new Error("no model to ask");
  await call("ask", { model, prompt: args.prompt, ...(args["max-tokens"] ? { max_tokens: Number(args["max-tokens"]) } : {}) });
  await call("budget");
}
await client.close();

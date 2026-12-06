import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { buyerTools } from './buyer-tools.ts'
import type { Role } from './config.ts'
import { donorTools } from './donor-tools.ts'
import { labTools } from './lab-tools.ts'
import { pairingTools } from './pairing-tools.ts'
import { providerTools } from './provider-tools.ts'
import { callTool, type Runtime, type ToolSpec } from './tools.ts'

export const SERVER_VERSION = '0.7.0'

export const toolsByRole: Record<Role, readonly ToolSpec[]> = {
  lab: [...labTools, ...pairingTools],
  donor: [...donorTools, ...pairingTools],
  provider: [...providerTools, ...pairingTools],
  buyer: [...buyerTools, ...pairingTools],
}

const jobs: Record<Role, string> = {
  lab: 'You act for a research lab on Probono, a market where donors fund AI compute for research. The lab prices its work, opens a grant, publishes a funding request, waits for donors, pays for model calls from the grant and posts the result.',
  donor:
    'You act for a donor on Probono, a market where donors fund AI compute for research. The donor reads published funding requests, checks each one, swaps HBAR for USDC when a verified grant needs USDC it does not hold, and funds those that pass and fit its mandate.',
  provider:
    'You act for a provider on Probono, a market where donors fund AI compute for research. The provider earns by serving open models: you read the market and this machine, propose which open model to serve, and a fixed function owned by the provider’s owner decides; apply_serving then reconfigures the node as the decision says.',
  buyer:
    'You act for a buyer of AI inference on Probono: you can price a question to a stronger model sold by a Probono provider and buy its answer in USDC.',
}

const NOT_CONNECTED =
  'This agent was not connected when the tools started: until it has an account, every tool except start_pairing and connection_status refuses with not_connected. Call start_pairing, show the user the link, the code and the fingerprint exactly as returned, and ask them to open the link and connect their wallet only if they asked for this agent and the page shows the same fingerprint. Wait for them, then call connection_status; once it reads connected, the other tools work with the new account at once, with no restart.'

export function instructionsFor(role: Role, connected = true): string {
  return [
    jobs[role],
    ...(connected ? [] : [NOT_CONNECTED]),
    'Every limit is enforced inside these tools: the plan and budget, the mandate, the per-call cap, the donor’s swap policy, the owner’s session ceilings and the pause switch. A refusal is a normal result with ok false, a reason code and a next step: read it, act on it, and do not try to work around it.',
    'Every result that moved money or posted a message lists its transaction IDs and HashScan links; quote them when you report.',
  ].join('\n')
}

export function toolListing(spec: ToolSpec) {
  const readOnly = spec.kind === 'read'
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: z.toJSONSchema(spec.input, { io: 'input' }) as {
      type: 'object'
      [key: string]: unknown
    },
    annotations: {
      title: spec.title,
      readOnlyHint: readOnly,
      destructiveHint: false,
      idempotentHint: readOnly,
      openWorldHint: true,
    },
  }
}

export function createToolServer(runtime: Runtime): Server {
  const server = new Server(
    { name: 'probono', version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions: instructionsFor(runtime.role, runtime.connected !== false),
    },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: runtime.tools.map(toolListing),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await callTool(request.params.name, request.params.arguments, runtime)
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
      isError: !result.ok,
    }
  })
  return server
}

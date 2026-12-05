import { parseArgs } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const { values } = parseArgs({
  options: {
    server: { type: 'string', default: 'src/main.ts' },
    role: { type: 'string' },
    call: { type: 'string' },
    args: { type: 'string', default: '{}' },
  },
})

const env = { ...process.env, ...(values.role ? { AGENT_ROLE: values.role } : {}) } as Record<
  string,
  string
>
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [values.server],
  env,
  stderr: 'inherit',
})
const client = new Client({ name: 'probono-try', version: '0.3.0' })
await client.connect(transport)

console.log(`instructions:\n${client.getInstructions()}\n`)
const { tools } = await client.listTools()
console.log(`tools: ${tools.map((tool) => tool.name).join(', ')}\n`)

if (values.call) {
  const result = await client.callTool({ name: values.call, arguments: JSON.parse(values.args) })
  const parts = result.content as { type: string; text?: string }[]
  console.log(`${values.call}${result.isError ? ' (refused)' : ''}:`)
  console.log(parts.map((part) => part.text ?? `[${part.type}]`).join('\n'))
}
await client.close()

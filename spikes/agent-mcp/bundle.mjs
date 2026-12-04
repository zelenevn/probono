// Bundles the MCP server and its dependencies into one file for the Claude Code
// plugin, so a lab needs only Node.js, not node_modules:
//   npm run bundle   ->   plugin/dist/probono-mcp.mjs
import { build } from "esbuild";

await build({
  entryPoints: ["src/server.ts"],
  outfile: "plugin/dist/probono-mcp.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: true,
  legalComments: "external",
  // Some dependencies are CommonJS and call require().
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: "warning",
});

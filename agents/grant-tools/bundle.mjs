import { build } from "esbuild";

await build({
  entryPoints: ["src/server.ts"],
  outfile: "../plugins/claude-code/dist/probono-mcp.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: true,
  legalComments: "external",
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: "warning",
});

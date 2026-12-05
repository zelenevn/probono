import { build } from 'esbuild'

await build({
  entryPoints: {
    'probono-mcp': 'src/main.ts',
    'run-donor': 'src/run-donor.ts',
    'run-lab': 'src/run-lab.ts',
  },
  outdir: '../plugins/claude-code/dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: true,
  legalComments: 'external',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: 'warning',
})

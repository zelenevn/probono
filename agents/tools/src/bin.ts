#!/usr/bin/env node
import { runConnectedCli } from './cli.ts'

process.exitCode = await runConnectedCli(process.argv.slice(2), {
  env: process.env,
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
})

import { Buffer } from 'buffer'

// Node globals that @hiero-ledger/sdk and the WalletConnect stack expect in the browser. Loaded
// by the Hedera driver before those libraries, so only the wallet chunk carries them: Buffer
// from the `buffer` package, and `global` for code written for Node.
const scope = globalThis as typeof globalThis & {
  Buffer?: typeof Buffer
  global?: typeof globalThis
}
scope.Buffer ??= Buffer
scope.global ??= globalThis

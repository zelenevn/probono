import type { AppKit } from '@reown/appkit'
import { probono } from '../../integrations/probono'
import { toMirrorTxId } from '../txid'
import type { TransactionIntent } from './intents'
import { forgetSavedWallet } from './savedWallet'
import { HEDERA_NETWORK, toAccountId, type WalletDriver } from './types'

// Real wallets: Reown AppKit with the native `hedera` adapter from @hashgraph/hedera-wallet-connect,
// the path the library recommends. Hedera testnet only; HashPack, Kabila and Dropp all speak it.
// This module is the root of the lazy wallet chunk: WalletProvider imports it with import()
// only when someone connects, lands on an apply screen, or reloads with a session.
//
// The libraries load inside `createHederaDriver`, after the Node polyfills, so they never run
// before Buffer exists.

/** How long a modal-less moment (between closing the picker and the session arriving) may last. */
const CLOSE_GRACE_MS = 1500

/** How long ending a WalletConnect session may wait for the relay before the page moves on. */
const END_SESSION_MS = 4000

export type HederaDriverOptions = {
  /**
   * The page had a session open (WalletProvider's flag) and a reload should bring it back.
   * Without it, whatever session the libraries kept is ended before AppKit starts, so Connect
   * asks which wallet to use.
   */
  keepSession: boolean
}

export async function createHederaDriver(
  projectId: string,
  { keepSession }: HederaDriverOptions,
): Promise<WalletDriver> {
  await import('./polyfills')
  const [
    {
      createNamespaces,
      HederaAdapter,
      HederaChainDefinition,
      HederaProvider,
      hederaNamespace,
      transactionToBase64String,
    },
    { createAppKit },
    sdk,
  ] = await Promise.all([
    import('@hashgraph/hedera-wallet-connect'),
    import('@reown/appkit'),
    import('@hiero-ledger/sdk'),
  ])

  let client: InstanceType<typeof sdk.Client> | undefined

  /** Builds the SDK transaction for an intent, paid by `payer`, frozen for testnet. */
  function buildTransaction(payer: string, intent: TransactionIntent) {
    const { AccountId, Hbar, TransactionId } = sdk
    let tx:
      | InstanceType<typeof sdk.TransferTransaction>
      | InstanceType<typeof sdk.TopicMessageSubmitTransaction>
      | InstanceType<typeof sdk.ContractExecuteTransaction>
      | InstanceType<typeof sdk.AccountUpdateTransaction>
      | InstanceType<typeof sdk.AccountCreateTransaction>
    switch (intent.kind) {
      case 'transfer': {
        const transfer = new sdk.TransferTransaction()
        if (intent.tinybars && intent.tinybars !== '0') {
          transfer
            .addHbarTransfer(intent.from, Hbar.fromTinybars(`-${intent.tinybars}`))
            .addHbarTransfer(intent.to, Hbar.fromTinybars(intent.tinybars))
        }
        if (intent.token) {
          const amount = BigInt(intent.token.amount)
          transfer
            .addTokenTransfer(
              intent.token.tokenId,
              intent.from,
              sdk.Long.fromString((-amount).toString()),
            )
            .addTokenTransfer(
              intent.token.tokenId,
              intent.to,
              sdk.Long.fromString(amount.toString()),
            )
        }
        if (intent.memo) transfer.setTransactionMemo(intent.memo)
        tx = transfer
        break
      }
      case 'topicMessage':
        tx = new sdk.TopicMessageSubmitTransaction()
          .setTopicId(intent.topicId)
          .setMessage(intent.message)
          // One chunk: Probono messages are at most 1024 bytes.
          .setMaxChunks(1)
        break
      case 'contractCall':
        tx = new sdk.ContractExecuteTransaction()
          .setContractId(intent.contractId)
          .setGas(intent.gas)
          .setPayableAmount(Hbar.fromTinybars(intent.payableTinybars))
          .setFunctionParameters(hexToBytes(intent.data))
        break
      case 'keyUpdate':
        tx = new sdk.AccountUpdateTransaction()
          .setAccountId(intent.accountId)
          .setKey(sdk.PublicKey.fromString(intent.publicKey))
        break
      case 'accountCreate': {
        const keys = intent.keys.map((k) =>
          k.type === 'ED25519'
            ? sdk.PublicKey.fromStringED25519(k.hex)
            : sdk.PublicKey.fromStringECDSA(k.hex),
        )
        tx = new sdk.AccountCreateTransaction()
          .setKeyWithoutAlias(new sdk.KeyList(keys, intent.threshold))
          .setInitialBalance(Hbar.fromTinybars(intent.initialTinybars))
          .setMaxAutomaticTokenAssociations(intent.maxAutoAssociations)
          .setAccountMemo(intent.accountMemo)
        break
      }
    }
    tx.setTransactionId(TransactionId.generate(AccountId.fromString(payer)))
    client ??= sdk.Client.forTestnet()
    return tx.freezeWith(client)
  }

  const testnet = HederaChainDefinition.Native.Testnet
  const origin = window.location.origin
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href
  // The wallet shows these; `url` must match the page's origin (allowed in the Reown project).
  const metadata = {
    name: 'Probono',
    description: 'Research compute funded by donors, paid on Hedera.',
    url: origin,
    icons: icon ? [icon] : [],
  }

  // Without namespaces at init, a session AppKit restores after a reload gets no hedera
  // provider and every signature fails with "nativeProvider not initialized". init reads
  // optionalNamespaces at runtime, but UniversalProviderOpts does not declare it.
  const providerOpts = { projectId, metadata, optionalNamespaces: createNamespaces([testnet]) }
  const provider = await HederaProvider.init(providerOpts)

  /** Ends the WalletConnect session in the wallet and in the local store, if there is one. */
  async function endWalletConnectSession() {
    if (!provider.session) return
    const timeout = new Promise<void>((resolve) => window.setTimeout(resolve, END_SESSION_MS))
    try {
      await Promise.race([provider.disconnect(), timeout])
    } catch (error) {
      console.warn('The WalletConnect session did not end cleanly.', error)
    }
  }

  // A session the page does not expect (one whose disconnect the relay never confirmed, or
  // left from before) would come back on Connect instead of the wallet picker.
  if (!keepSession) {
    forgetSavedWallet()
    await endWalletConnectSession()
  }

  const adapter = new HederaAdapter({ projectId, networks: [testnet], namespace: hederaNamespace })
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches

  const appKit: AppKit = createAppKit({
    adapters: [adapter],
    // The library's documented setup: HederaProvider extends UniversalProvider, but AppKit's
    // copy of the type differs (see the package README).
    universalProvider: provider as unknown as NonNullable<
      Parameters<typeof createAppKit>[0]['universalProvider']
    >,
    projectId,
    metadata,
    networks: [testnet],
    defaultNetwork: testnet,
    themeMode: prefersDark ? 'dark' : 'light',
    // Sign-in only: no email or social accounts, swaps, on-ramp, history or analytics.
    features: {
      analytics: false,
      email: false,
      socials: false,
      swaps: false,
      onramp: false,
      send: false,
      receive: false,
      history: false,
    },
  })

  const currentAccount = () => toAccountId(appKit.getAccount(hederaNamespace)?.address)

  /** A disconnect in progress; Connect waits for it. */
  let ending: Promise<void> | null = null

  async function endSession() {
    try {
      await appKit.disconnect(hederaNamespace)
    } catch (error) {
      console.warn('AppKit could not disconnect the wallet.', error)
    }
    // The Hedera adapter's disconnect never tells AppKit, which keeps the old account: the next
    // Connect returned it without opening the picker. End the session, reset the account and
    // forget the saved wallet here.
    await endWalletConnectSession()
    appKit.resetAccount(hederaNamespace)
    appKit.setConnectedWalletInfo(null, hederaNamespace)
    appKit.setStatus('disconnected', hederaNamespace)
    forgetSavedWallet()
  }

  return {
    async restore() {
      // AppKit restores a saved WalletConnect session on its own. Wait until it settles.
      const settled = (status: string | undefined) =>
        status === 'connected' || status === 'disconnected'
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => finish(currentAccount()), 8000)
        const unsubscribe = appKit.subscribeAccount((account) => {
          if (settled(account.status))
            finish(account.isConnected ? toAccountId(account.address) : null)
        }, hederaNamespace)
        function finish(accountId: string | null) {
          window.clearTimeout(timer)
          unsubscribe()
          resolve(accountId)
        }
        const now = appKit.getAccount(hederaNamespace)
        if (settled(now?.status)) finish(now?.isConnected ? currentAccount() : null)
      })
    },

    async connect() {
      // Connect right after Disconnect: let the old session end first.
      await ending
      const existing = currentAccount()
      if (existing) return existing
      return new Promise((resolve) => {
        let closeTimer: number | undefined
        const unsubscribeAccount = appKit.subscribeAccount((account) => {
          const accountId = account.isConnected ? toAccountId(account.address) : null
          if (accountId) finish(accountId)
        }, hederaNamespace)
        const unsubscribeState = appKit.subscribeState((state) => {
          if (state.open) {
            window.clearTimeout(closeTimer)
            return
          }
          // Closing the picker right after approving can precede the account event.
          closeTimer = window.setTimeout(() => finish(currentAccount()), CLOSE_GRACE_MS)
        })
        function finish(accountId: string | null) {
          window.clearTimeout(closeTimer)
          unsubscribeAccount()
          unsubscribeState()
          if (accountId) void appKit.close()
          resolve(accountId)
        }
        appKit.open({ view: 'Connect', namespace: hederaNamespace }).catch(() => finish(null))
      })
    },

    disconnect() {
      ending ??= endSession().finally(() => {
        ending = null
      })
      return ending
    },

    async signMessage(accountId, text) {
      // HIP-820: the wallet prefixes "\x19Hedera Signed Message:\n<length>" before signing.
      const { signatureMap } = await provider.hedera_signMessage({
        signerAccountId: `${HEDERA_NETWORK}:${accountId}`,
        message: text,
      })
      return { signatureMap }
    },

    async execute(accountId, intent) {
      const transaction = buildTransaction(accountId, intent)
      const result = await provider.hedera_signAndExecuteTransaction({
        signerAccountId: `${HEDERA_NETWORK}:${accountId}`,
        transactionList: transactionToBase64String(transaction),
      })
      const transactionId = toMirrorTxId(String(result.transactionId))
      const entityId = await waitForResult(transactionId)
      return { transactionId, entityId }
    },

    onAccountChange(listener) {
      let last = currentAccount()
      return appKit.subscribeAccount((account) => {
        const next = account.isConnected ? toAccountId(account.address) : null
        if (account.status === 'connecting' || account.status === 'reconnecting') return
        if (next !== last) {
          last = next
          listener(next)
        }
      }, hederaNamespace)
    },
  }
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '')
  const bytes = new Uint8Array(clean.length / 2)
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** How long to wait for the Mirror Node to report a submitted transaction's final result. */
const RESULT_WAIT_MS = 60_000

/**
 * The wallet answers once the network accepts the transaction, before it runs. Waits until the
 * Mirror Node reports the result and throws with the result code unless it is SUCCESS, so a
 * failed transfer, swap or message never shows as done. Resolves with the record's `entity_id`
 * (the account an AccountCreate made), or null.
 */
async function waitForResult(transactionId: string): Promise<string | null> {
  const url = `${probono.mirrorNodeUrl}/api/v1/transactions/${transactionId}`
  const until = Date.now() + RESULT_WAIT_MS
  while (Date.now() < until) {
    await new Promise((resolve) => window.setTimeout(resolve, 1500))
    try {
      const response = await fetch(url, { headers: { accept: 'application/json' } })
      if (!response.ok) continue
      const body = (await response.json()) as {
        transactions?: Array<{ result?: string; entity_id?: string | null }>
      }
      const record = body.transactions?.[0]
      const result = record?.result
      if (!result) continue
      if (result === 'SUCCESS') return record?.entity_id ?? null
      throw new Error(`The transaction failed on Hedera: ${result}.`)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('The transaction failed')) throw error
    }
  }
  throw new Error(
    `The transaction ${transactionId} was sent, but Hedera has not confirmed it yet. Check it on HashScan before trying again.`,
  )
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { platformApiConfigured, ServiceError } from '../../integrations/platform'
import { hashscanAccount } from '../../shared/explorer'
import { QueryState } from '../../shared/QueryState'
import { formatDayTime } from '../../shared/time'
import { ExtLink } from '../../shared/ui/ExtLink'
import { Page } from '../../shared/ui/Page'
import { ConfirmTransaction, useTransaction } from '../../shared/wallet/ConfirmTransaction'
import type { ExecutedTransaction } from '../../shared/wallet/intents'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { useApplication } from '../applications/queries'
import { StatusCard } from '../applications/StatusCard'
import { readAgentAccount } from '../owner/account'
import { simpleMirrorKey } from '../owner/key'
import { attachAccount, fetchPairing, normalizeCode, type Pairing, pairingErrorText } from './api'
import s from './Connect.module.css'
import { ConnectApply } from './ConnectApply'
import { createdAccount } from './mirror'
import {
  accountIntent,
  appliesHere,
  DEFAULT_HBAR,
  HBAR_PURPOSE,
  MAX_HBAR,
  MIN_HBAR,
  parseHbar,
  ROLE_NAMES,
  stepOf,
} from './model'
import { readLocal, saveLocal } from './storage'

// /connect/:code: an agent ran `probono connect`, made its own key and printed this link. The
// person checks the key's fingerprint, connects a wallet, and signs one transaction that creates
// the agent's account ("the agent's key or the wallet's key") with some HBAR; the page attaches
// that account to the pairing, then, for labs and providers, applies for the agent's name. The
// agent polls the code and picks everything up itself. A reload continues from the pairing's
// status and what this browser stored (storage.ts).

const POLL_MS = 10_000

const notFound = (error: unknown) =>
  error instanceof ServiceError && (error.status === 404 || error.status === 410)

export function ConnectPage() {
  const { code: raw = '' } = useParams()
  const code = normalizeCode(raw)

  if (!code) return <Problem title="This is not a connection code">{RERUN}</Problem>
  if (!platformApiConfigured())
    return (
      <Problem title="Connecting is not available here">
        The platform API is not configured on this deployment, so the connection cannot be read.
      </Problem>
    )
  return <Connect code={code} />
}

const RERUN = (
  <>
    Run <span className="mono">probono connect</span> again on the machine where your agent runs,
    and open the new link it prints.
  </>
)

function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Page className={s.page}>
      <header className={s.intro}>
        <p className="pb-eyebrow">Connect an agent</p>
        <h1 className="pb-title">{title}</h1>
        <p className={s.lede}>{children}</p>
      </header>
    </Page>
  )
}

function usePairing(code: string) {
  return useQuery({
    queryKey: ['pairing', code],
    queryFn: ({ signal }) => fetchPairing(code, signal),
    refetchInterval: (q) => {
      const status = q.state.data?.status
      if (status === 'expired' || status === 'name_issued' || notFound(q.state.error)) return false
      return POLL_MS
    },
    retry: (count, error) => !notFound(error) && count < 2,
  })
}

function Connect({ code }: { code: string }) {
  const pairing = usePairing(code)
  if (pairing.isPending)
    return (
      <Page className={s.page}>
        <p className="pb-hint" role="status">
          Reading the connection {code}…
        </p>
      </Page>
    )
  if (pairing.isError && !pairing.data) {
    if (notFound(pairing.error))
      return <Problem title="No connection with this code">{RERUN}</Problem>
    return (
      <Page className={s.page}>
        <div className="pb-error" role="alert">
          <p>{pairingErrorText(pairing.error)}</p>
          <button
            type="button"
            className="pb-btn pb-btn--secondary pb-btn--sm"
            onClick={() => pairing.refetch()}
          >
            Try again
          </button>
        </div>
      </Page>
    )
  }
  return <Steps pairing={pairing.data} />
}

function Steps({ pairing }: { pairing: Pairing }) {
  const wallet = useWallet()
  const { preload } = wallet
  useEffect(preload, [preload])
  const [local, setLocal] = useState(() => readLocal(pairing.code))
  const remember = useCallback(
    (value: { transactionId: string; accountId: string | null }) => {
      saveLocal(pairing.code, value)
      setLocal(value)
    },
    [pairing.code],
  )
  const step = stepOf(pairing, local !== null, Date.now())
  const [confirmed, setConfirmed] = useState(pairing.status !== 'waiting')
  const role = ROLE_NAMES[pairing.role]

  if (step.kind === 'expired') {
    return (
      <Problem title="This code has expired">
        Codes last 15 minutes until an account is attached. {RERUN}
        {local?.accountId && (
          <>
            {' '}
            The account this browser created, {local.accountId}, is yours to manage on the{' '}
            <Link to={`/owner?account=${encodeURIComponent(local.accountId)}`}>owner page</Link>.
          </>
        )}
      </Problem>
    )
  }

  const connected = wallet.status === 'connected' && wallet.accountId !== null
  // Attached by another browser and another wallet: say so before anything else.
  const usedElsewhere =
    pairing.status !== 'waiting' &&
    local === null &&
    connected &&
    pairing.ownerAccount !== null &&
    pairing.ownerAccount !== wallet.accountId
  const order = ['check', 'wallet', 'create', 'attach', 'apply', 'done'] as const
  const current =
    step.kind !== 'create' ? step.kind : !confirmed ? 'check' : !connected ? 'wallet' : 'create'
  const at = order.indexOf(current)
  const accountId = 'accountId' in step ? step.accountId : (local?.accountId ?? '')
  const state = (name: (typeof order)[number]) => {
    const i = order.indexOf(name)
    return i < at ? 'done' : i === at ? 'current' : 'later'
  }

  return (
    <Page className={s.page}>
      <header className={s.intro}>
        <p className="pb-eyebrow">Connect an agent</p>
        <h1 className="pb-title">Give your {role} agent its own account</h1>
        <p className={s.lede}>
          Your wallet signs one transaction that creates the agent’s account. Your key stays in your
          wallet, the agent’s key on its machine.
        </p>
        <p className={s.meta}>
          <span className={s.metaRole}>{role.charAt(0).toUpperCase() + role.slice(1)} agent</span>
          <span>
            Code <span className={s.code}>{pairing.code}</span>
          </span>
          {pairing.status === 'waiting' && <span>Expires {formatDayTime(pairing.expiresAt)}</span>}
        </p>
      </header>

      {usedElsewhere && (
        <p className="pb-notice" role="note" data-testid="used-elsewhere">
          <span>
            This code already has an agent account, {pairing.accountId}, owned by{' '}
            {pairing.ownerAccount}. If you did not create it, do not continue here: run{' '}
            <span className="mono">probono connect</span> again for a new code.
          </span>
        </p>
      )}

      <ol className={s.steps}>
        <Step n={1} title="Check the code" state={state('check')}>
          <CodeCheck
            pairing={pairing}
            confirmed={confirmed}
            onConfirm={setConfirmed}
            compact={state('check') === 'done'}
          />
        </Step>

        <Step n={2} title="Your wallet" state={state('wallet')}>
          {connected ? (
            <p>
              Connected as <span className="mono">{wallet.accountId}</span>.
            </p>
          ) : (
            <ConnectWallet why="The wallet pays for the agent’s account and becomes its owner: its key can always withdraw the funds or take the agent’s key off." />
          )}
        </Step>

        <Step n={3} title="Create the agent’s account" state={state('create')}>
          {step.kind === 'create' ? (
            confirmed && connected ? (
              <CreateAccount pairing={pairing} tooLate={step.tooLate} onCreated={remember} />
            ) : (
              <p className="pb-hint">
                {confirmed ? 'Connect your wallet first.' : 'Check the code first.'}
              </p>
            )
          ) : (
            <p>
              Created <AccountLink id={accountId} />.
            </p>
          )}
        </Step>

        <Step n={4} title="Hand it to the agent" state={state('attach')}>
          {step.kind === 'attach' ? (
            <Attach pairing={pairing} local={local} onAccount={remember} />
          ) : step.kind === 'create' ? (
            <p className="pb-hint">The agent learns its account as soon as it is created.</p>
          ) : (
            <p>The agent has its account; it picks it up by itself.</p>
          )}
        </Step>

        {appliesHere(pairing.role) && (
          <Step n={5} title="Apply for the agent’s name" state={state('apply')}>
            {step.kind === 'apply' ? (
              <OwnerOnly pairing={pairing}>
                <ConnectApply
                  pairing={pairing as Pairing & { role: 'lab' | 'provider' }}
                  accountId={step.accountId}
                />
              </OwnerOnly>
            ) : step.kind === 'done' ? (
              <p>Applied. A person reviews the name; the agent picks it up once it is issued.</p>
            ) : (
              <p className="pb-hint">
                After the account: the same application as on the {role} page, with the agent’s
                account filled in.
              </p>
            )}
          </Step>
        )}

        <Step n={appliesHere(pairing.role) ? 6 : 5} title="Done" state={state('done')}>
          {step.kind === 'done' ? (
            <Done pairing={pairing} accountId={step.accountId} applicationId={step.applicationId} />
          ) : (
            <p className="pb-hint">You can go back to the terminal once the account is attached.</p>
          )}
        </Step>
      </ol>
    </Page>
  )
}

function Step({
  n,
  title,
  state,
  children,
}: {
  n: number
  title: string
  state: 'done' | 'current' | 'later'
  children: ReactNode
}) {
  const headingId = useId()
  return (
    <li
      className={s.step}
      data-state={state}
      aria-labelledby={headingId}
      aria-current={state === 'current' ? 'step' : undefined}
    >
      <span className={s.marker} aria-hidden="true">
        {state === 'done' ? '✓' : n}
      </span>
      <div className={s.stepMain}>
        <h2 id={headingId} className={s.stepTitle}>
          {title}
        </h2>
        <div className={state === 'current' ? `${s.stepBody} ${s.stepCard}` : s.stepBody}>
          {children}
        </div>
      </div>
    </li>
  )
}

function AccountLink({ id }: { id: string }) {
  return id ? (
    <ExtLink href={hashscanAccount(id)}>
      <span className="mono">{id}</span>
    </ExtLink>
  ) : (
    <span>an account</span>
  )
}

/** Step 1: whose agent this is. The fingerprint is the guard against someone else's link. */
function CodeCheck({
  pairing,
  confirmed,
  onConfirm,
  compact = false,
}: {
  pairing: Pairing
  confirmed: boolean
  onConfirm: (yes: boolean) => void
  /** Checked and passed: one line with the fingerprint, the box still there to undo. */
  compact?: boolean
}) {
  const checkId = useId()
  const box = pairing.status === 'waiting' && (
    <label className={compact ? s.checkSmall : s.check} htmlFor={checkId}>
      <input
        id={checkId}
        type="checkbox"
        checked={confirmed}
        onChange={(e) => onConfirm(e.target.checked)}
      />
      <span>I started this connection and my terminal shows the same fingerprint.</span>
    </label>
  )
  if (compact)
    return (
      <>
        <p>
          Fingerprint{' '}
          <span className={s.code} data-testid="fingerprint">
            {pairing.fingerprint}
          </span>{' '}
          matches your terminal.
        </p>
        {box}
      </>
    )
  return (
    <>
      <div className={s.print}>
        <p className={s.printLabel}>Agent key fingerprint</p>
        <p className={s.fingerprint} data-testid="fingerprint">
          {pairing.fingerprint}
        </p>
        <p className={s.printHint}>Your agent’s terminal shows the same four groups.</p>
      </div>
      <p className={s.warn}>
        Continue only if your own agent printed this link. Whoever holds the agent’s key can spend
        from the account created here, so never use a link someone sent you.
      </p>
      {box}
    </>
  )
}

/** The wallet's own key, for the new account's key list. Only a single key fits the list. */
function useWalletKey(accountId: string | null) {
  return useQuery({
    queryKey: ['connect', 'wallet-key', accountId],
    queryFn: async ({ signal }) => {
      const account = await readAgentAccount(accountId ?? '', signal)
      return { key: simpleMirrorKey(account.key), hbar: account.hbar }
    },
    enabled: accountId !== null,
    staleTime: 60_000,
  })
}

/** Step 3: what the wallet signs, in plain words, then the transaction itself. */
function CreateAccount({
  pairing,
  tooLate,
  onCreated,
}: {
  pairing: Pairing
  tooLate: boolean
  onCreated: (value: { transactionId: string; accountId: string | null }) => void
}) {
  const wallet = useWallet()
  const amountId = useId()
  const [text, setText] = useState(String(DEFAULT_HBAR[pairing.role]))
  const amount = parseHbar(text)
  const walletKey = useWalletKey(wallet.accountId)
  const onSent = useCallback(
    (tx: ExecutedTransaction) =>
      onCreated({ transactionId: tx.transactionId, accountId: tx.entityId ?? null }),
    [onCreated],
  )
  const tx = useTransaction(onSent)

  if (tooLate)
    return (
      <p className="pb-error" role="alert">
        This code expires in less than three minutes, too soon to create the account safely. Run{' '}
        <span className="mono">probono connect</span> again and open the new link.
      </p>
    )

  const key = walletKey.data?.key ?? null
  const intent = amount.ok && key ? accountIntent(pairing, key, amount.hbar) : null

  return (
    <>
      <ul className={s.points}>
        <li>A new Hedera account is created for your agent.</li>
        <li>
          Either the agent’s key or your wallet can control it. You can withdraw its funds or take
          the agent’s key off at any time, on the <Link to="/owner">owner page</Link>.
        </li>
        <li>The HBAR below moves from your wallet to the new account.</li>
      </ul>
      <div className={s.amount}>
        <label className="pb-label" htmlFor={amountId}>
          Starting balance
        </label>
        <div className="pb-input-group">
          <input
            id={amountId}
            className="pb-input pb-input--mono"
            inputMode="decimal"
            autoComplete="off"
            value={text}
            disabled={tx.phase === 'signing' || tx.phase === 'sent'}
            onChange={(e) => setText(e.target.value)}
            aria-describedby={`${amountId}-hint`}
          />
          <span className="pb-input-affix">HBAR</span>
        </div>
        <p className="pb-hint" id={`${amountId}-hint`}>
          {MIN_HBAR} to {MAX_HBAR} HBAR. {HBAR_PURPOSE[pairing.role]}
        </p>
        {!amount.ok && <p className="pb-error">{amount.error}</p>}
      </div>
      {walletKey.isPending ? (
        <p className="pb-hint">Reading your wallet’s key on the Mirror Node…</p>
      ) : walletKey.isError ? (
        <p className="pb-error" role="alert">
          Could not read your wallet account: {walletKey.error.message}{' '}
          <button
            type="button"
            className="pb-btn pb-btn--ghost pb-btn--sm"
            onClick={() => walletKey.refetch()}
          >
            Retry
          </button>
        </p>
      ) : !key ? (
        <p className="pb-error" role="alert">
          Your wallet account has a key made of several keys. The agent’s account needs your
          wallet’s single key; connect a wallet account with one ED25519 or ECDSA key.
        </p>
      ) : (
        intent && (
          <ConfirmTransaction
            intent={intent}
            why="Creates your agent’s account with the key “the agent’s key or yours”, and pays its starting balance from your wallet."
            phase={tx.phase}
            error={tx.error}
            tx={tx.tx}
            confirmLabel="Create the account"
            onConfirm={() => void tx.send(intent)}
          />
        )
      )}
    </>
  )
}

/**
 * Step 4: tell the service which account was created. It checks the key on the Mirror Node; the
 * account counts as created only once the service says `account_created`.
 */
function Attach({
  pairing,
  local,
  onAccount,
}: {
  pairing: Pairing
  local: { transactionId: string; accountId: string | null } | null
  onAccount: (value: { transactionId: string; accountId: string | null }) => void
}) {
  const client = useQueryClient()
  const accountId = local?.accountId ?? null
  // The wallet did not report the new account (or the page reloaded first): read the record.
  const lookup = useQuery({
    queryKey: ['connect', 'created', local?.transactionId],
    queryFn: ({ signal }) => createdAccount(local?.transactionId ?? '', signal),
    enabled: !accountId && Boolean(local?.transactionId),
    refetchInterval: (q) => (q.state.data ? false : 3000),
  })
  useEffect(() => {
    if (lookup.data && local)
      onAccount({ transactionId: local.transactionId, accountId: lookup.data })
  }, [lookup.data, local, onAccount])

  const attach = useMutation({
    mutationFn: (id: string) => attachAccount(pairing.code, id),
    onSuccess: (next) => client.setQueryData(['pairing', pairing.code], next),
  })
  const sentFor = useRef<string | null>(null)
  useEffect(() => {
    if (!accountId || sentFor.current === accountId) return
    sentFor.current = accountId
    attach.mutate(accountId)
  }, [accountId, attach])

  if (!accountId)
    return lookup.isError ? (
      <p className="pb-error" role="alert">
        {lookup.error.message}
      </p>
    ) : (
      <p className="pb-hint" role="status">
        Waiting for the Mirror Node to show the new account…
      </p>
    )

  const error = attach.error
  const mismatch = error instanceof ServiceError && error.code === 'account_mismatch'
  return (
    <>
      <p>
        New account: <AccountLink id={accountId} />
      </p>
      {attach.isPending && (
        <p className="pb-hint" role="status">
          Handing the account to the agent…
        </p>
      )}
      {error && (
        <div className="pb-error" role="alert">
          <p>{pairingErrorText(error)}</p>
          {mismatch ? (
            <p>
              Your HBAR is not lost: your wallet’s key controls the account. Withdraw it on the{' '}
              <Link to={`/owner?account=${encodeURIComponent(accountId)}`}>owner page</Link>.
            </p>
          ) : (
            <button
              type="button"
              className="pb-btn pb-btn--secondary pb-btn--sm"
              onClick={() => attach.mutate(accountId)}
            >
              Try again
            </button>
          )}
        </div>
      )}
    </>
  )
}

/** The application must come from the wallet that owns the agent's account. */
function OwnerOnly({ pairing, children }: { pairing: Pairing; children: ReactNode }) {
  const wallet = useWallet()
  if (wallet.status !== 'connected' || !wallet.accountId)
    return (
      <ConnectWallet why="Sign the application with the wallet that created the agent’s account." />
    )
  if (pairing.ownerAccount && wallet.accountId !== pairing.ownerAccount)
    return (
      <p className="pb-error" role="alert">
        The agent’s account belongs to <span className="mono">{pairing.ownerAccount}</span>, but
        your wallet is connected as <span className="mono">{wallet.accountId}</span>. Switch to the
        owner’s account in your wallet to apply.
      </p>
    )
  return <>{children}</>
}

/** The last step: what the agent does now, the name's status, and where to manage the agent. */
function Done({
  pairing,
  accountId,
  applicationId,
}: {
  pairing: Pairing
  accountId: string
  applicationId: string | null
}) {
  return (
    <>
      <p className="pb-notice" data-tone="success" role="status">
        <span>
          You can go back to the terminal now: the agent picks up its account by itself
          {applicationId ? ', and its name once a person approves it' : ''}.
        </span>
      </p>
      {pairing.role === 'donor' && (
        <p>
          Donor names come after a first gift: once the agent has given, apply for its name on{' '}
          <Link to="/donor/apply">the donor page</Link>. A person reviews every donor name.
        </p>
      )}
      {applicationId && <ApplicationStatus id={applicationId} />}
      <p>
        Manage the agent, withdraw its funds or take its key off on the{' '}
        <Link to={`/owner?account=${encodeURIComponent(accountId)}`}>owner page</Link>.
      </p>
    </>
  )
}

function ApplicationStatus({ id }: { id: string }) {
  const application = useApplication(id)
  return <QueryState query={application}>{(app) => <StatusCard application={app} />}</QueryState>
}

/** Connect button and why, without the numbered card of the apply screens (this is a step already). */
function ConnectWallet({ why }: { why: string }) {
  const wallet = useWallet()
  if (wallet.availability === 'unconfigured')
    return <p className="pb-hint">Wallet sign-in is not configured on this deployment.</p>
  const connecting = wallet.status === 'connecting'
  return (
    <>
      <p>{why}</p>
      <p>
        <button
          type="button"
          className="pb-btn pb-btn--primary"
          disabled={connecting}
          onClick={() => void wallet.connect()}
        >
          {connecting ? 'Connecting…' : 'Connect wallet'}
        </button>
      </p>
      {wallet.error && (
        <p className="pb-error" role="alert">
          {wallet.error}
        </p>
      )}
    </>
  )
}

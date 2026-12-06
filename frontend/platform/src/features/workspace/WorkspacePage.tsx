import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, type ReactNode, Suspense, useId, useState } from 'react'
import { Link } from 'react-router'
import {
  type PlatformConfig,
  platformApiConfigured,
  usePlatformConfig,
} from '../../integrations/platform'
import { formatDayTime } from '../../shared/time'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { WalletStep } from '../applications/WalletStep'
import {
  fetchIssuedLabs,
  fetchRunnerGrants,
  fetchSignerGrant,
  type LabApplication,
  type RunnerGrant,
} from './api'
import { GrantPanel } from './GrantPanel'
import { Problem, RunnerFacts, SignCard, Step } from './parts'
import { useProgress } from './progress'
import { RunnerSessionProvider, useRunnerSession } from './session'
import s from './Workspace.module.css'

// /lab and /lab/workspace: a lab with an issued name, working in the browser with its wallet. The wallet
// signs five things per grant (sign-in, spec, request, report, result); the web runner holds the
// grant key and runs the paid calls.

// The form resolves provider names in ENS (viem): loaded only when a lab starts a new grant.
const NewGrantForm = lazy(() => import('./NewGrantForm').then((m) => ({ default: m.NewGrantForm })))

export function WorkspacePage() {
  const wallet = useWallet()
  const config = usePlatformConfig()

  if (!platformApiConfigured()) {
    return (
      <Setup>
        <p className="pb-notice" role="status">
          The platform API address is not configured on this site, so the workspace cannot start.
        </p>
      </Setup>
    )
  }
  if (config.isPending) {
    return (
      <Setup>
        <p className="pb-hint">Loading the platform configuration…</p>
      </Setup>
    )
  }
  if (config.isError) {
    return (
      <Setup>
        <Problem error={config.error} onRetry={() => void config.refetch()} />
      </Setup>
    )
  }
  if (wallet.status !== 'connected' || !wallet.accountId) {
    return (
      <Setup>
        <ConnectStep />
      </Setup>
    )
  }
  return <LabGate config={config.data} accountId={wallet.accountId} />
}

const CONNECT_TEXT =
  'Connect the wallet that holds your lab account. It signs your sign-in, your uploads and the two messages every grant publishes.'
const ConnectStep = () => <WalletStep body={CONNECT_TEXT} />

/** Before the workspace opens: the intro, the steps to get in and the runner facts beside them. */
function Setup({ children }: { children: ReactNode }) {
  return (
    <Page className={s.page}>
      <header className={s.intro}>
        <p className="pb-eyebrow">Lab workspace</p>
        <h1 className="pb-title">Run a grant in the browser</h1>
        <p className={s.lede}>
          Open a grant, publish its request, pay for model calls and publish the result, with your
          Hedera wallet and no agent to install.
        </p>
      </header>
      <div className={s.setup}>
        <div className={s.setupMain}>{children}</div>
        <aside className={s.aside} aria-label="About the web runner">
          <RunnerFacts />
        </aside>
      </div>
    </Page>
  )
}

/** The workspace is for a lab whose issued name points to the wallet's own account. */
function LabGate({ config, accountId }: { config: PlatformConfig; accountId: string }) {
  const labs = useQuery({
    queryKey: ['workspace', 'labs', accountId],
    queryFn: ({ signal }) => fetchIssuedLabs(accountId, signal),
  })
  if (labs.isPending) {
    return (
      <Setup>
        <ConnectStep />
        <p className="pb-hint">Looking up your lab name…</p>
      </Setup>
    )
  }
  if (labs.isError) {
    return (
      <Setup>
        <ConnectStep />
        <Problem error={labs.error} onRetry={() => void labs.refetch()} />
      </Setup>
    )
  }
  const lab = labs.data.find((l) => l.agentAccount === accountId && l.ensName)
  if (!lab) {
    return (
      <Setup>
        <ConnectStep />
        <NoLab labs={labs.data} accountId={accountId} />
      </Setup>
    )
  }
  return (
    <RunnerSessionProvider config={config}>
      <SignedIn config={config} lab={lab} />
    </RunnerSessionProvider>
  )
}

function NoLab({ labs, accountId }: { labs: LabApplication[]; accountId: string }) {
  const elsewhere = labs.filter((l) => l.agentAccount !== accountId)
  return (
    <section className="pb-notice" aria-label="No lab for this account">
      {elsewhere.length > 0 ? (
        <p>
          Your lab name {elsewhere[0]?.ensName} points to the agent account{' '}
          {elsewhere[0]?.agentAccount}, not to {accountId}. The browser workspace needs the lab's
          account in this wallet, because only that account can publish the request. Run the agent
          instead, or connect the wallet that holds {elsewhere[0]?.agentAccount}.
        </p>
      ) : (
        <p>
          {accountId} has no issued lab name yet. Apply on the <Link to="/lab">Lab</Link> page with
          this account as the agent account, then come back once the name is issued.
        </p>
      )}
    </section>
  )
}

function SignedIn({ config, lab }: { config: PlatformConfig; lab: LabApplication }) {
  const session = useRunnerSession()
  const wallet = useWallet()
  const labName = lab.ensName ?? ''
  if (!session.session) {
    return (
      <Setup>
        <ConnectStep />
        <p className={s.labLine} role="status" data-testid="lab-check">
          Lab <strong>{labName}</strong> points to {wallet.accountId}, the account in your wallet.
          Requests and results you publish here will be accepted as the lab's.{' '}
          <Link to="/lab/name">Name and agent setup</Link>
        </p>
        <Step n={2} title="Sign in to the web runner">
          {session.ended === 'expired' && (
            <p className="pb-notice" role="status">
              Your session has ended (sessions last two hours). Sign in again to continue.
            </p>
          )}
          <SignCard
            what="A Probono sign-in for the web runner."
            why="It proves to the web runner that you control this account, so it opens grants and runs calls for your lab. It moves no money. The session lasts two hours and is kept only in this tab."
            rows={[
              ['Account', wallet.accountId ?? ''],
              ['Network', 'hedera:testnet'],
            ]}
            busy={session.signingIn}
            label="Sign in with wallet"
            onSign={() => void session.signIn()}
          />
          {session.error && (
            <p className="pb-error" role="alert">
              {session.error}
            </p>
          )}
        </Step>
      </Setup>
    )
  }
  return <Workspace config={config} labName={labName} />
}

/** Signed in: one status line, then the picked grant as a dashboard. */
function Workspace({ config, labName }: { config: PlatformConfig; labName: string }) {
  const { session, withToken, signOut } = useRunnerSession()
  const client = useQueryClient()
  const { progress, save } = useProgress()
  const pickerId = useId()
  const [picked, setPicked] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const grants = useQuery({
    queryKey: ['workspace', 'runner-grants', session?.accountId],
    queryFn: ({ signal }) => withToken((token) => fetchRunnerGrants(config, token, signal)),
    refetchInterval: 15_000,
  })
  const list = grants.data ?? []
  // The picked grant, else the newest one, so the page always opens on a grant.
  const selected = picked ?? list[0]?.grantId ?? null
  // The runner lists grants without titles; the signer has each published request's title, and
  // shares this cache with the open grant's panel.
  const signed = useQueries({
    queries: list.map((g) => ({
      queryKey: ['workspace', 'signer', g.grantId],
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchSignerGrant(config, g.grantId, signal),
      staleTime: 60_000,
      retry: false,
    })),
  })
  const name = (g: RunnerGrant, i: number) =>
    signed[i]?.data?.terms?.title ||
    progress[g.grantId]?.draft?.title ||
    g.title ||
    `Untitled grant (${g.grantId.replace(/^grant-/, '').slice(0, 8)})`

  const picker =
    list.length > 0 && !creating ? (
      <>
        <label className="pb-visually-hidden" htmlFor={pickerId}>
          Grant
        </label>
        <select
          id={pickerId}
          className={`pb-input ${s.picker}`}
          value={selected ?? ''}
          onChange={(e) => setPicked(e.target.value)}
        >
          {list.map((g, i) => (
            <option key={g.grantId} value={g.grantId}>
              {name(g, i)}
            </option>
          ))}
        </select>
      </>
    ) : null

  return (
    <Page className={s.page}>
      <p className={s.statusBar} role="status">
        <span className={s.statusLab} data-testid="lab-check">
          <span className={s.live} aria-hidden="true" />
          {labName}
        </span>
        <span>
          Wallet <span className="mono">{session?.accountId}</span>
        </span>
        {session && <span>Signed in until {formatDayTime(session.expiresAt)}</span>}
        <Link to="/lab/name">Name and agent setup</Link>
        <button
          type="button"
          className={`pb-btn pb-btn--ghost pb-btn--sm ${s.statusEnd}`}
          onClick={signOut}
        >
          Sign out
        </button>
      </p>

      <header className={s.dashHead}>
        <div className={s.dashTitle}>
          <h1 className="pb-eyebrow">Lab workspace</h1>
          {creating ? <p className={s.newTitle}>New grant</p> : picker}
        </div>
        {creating ? (
          <button
            type="button"
            className="pb-btn pb-btn--secondary"
            onClick={() => setCreating(false)}
          >
            Cancel
          </button>
        ) : (
          <button
            type="button"
            className="pb-btn pb-btn--primary"
            onClick={() => setCreating(true)}
          >
            New grant
          </button>
        )}
      </header>

      {grants.isPending && <p className="pb-hint">Loading your grants…</p>}
      {grants.isError && !grants.data && (
        <Problem error={grants.error} onRetry={() => void grants.refetch()} />
      )}

      {creating ? (
        <Suspense fallback={<p className="pb-hint">Loading the form…</p>}>
          <NewGrantForm
            config={config}
            labName={labName}
            onCancel={() => setCreating(false)}
            onOpened={(grant, draft) => {
              save(grant.grantId, { accountId: grant.accountId, draft })
              setCreating(false)
              setPicked(grant.grantId)
              void client.invalidateQueries({ queryKey: ['workspace', 'runner-grants'] })
            }}
          />
        </Suspense>
      ) : selected ? (
        <GrantPanel
          key={selected}
          config={config}
          labName={labName}
          grantId={selected}
          progress={progress[selected]}
          save={save}
        />
      ) : (
        grants.data && (
          <section className={s.empty}>
            <h2 className="pb-card__title">No grants yet</h2>
            <p className="pb-hint">
              A grant holds one piece of work: its specification, a plan of model calls and the
              budget donors fund. Open the first one with New grant.
            </p>
            <RunnerFacts />
          </section>
        )
      )}
    </Page>
  )
}

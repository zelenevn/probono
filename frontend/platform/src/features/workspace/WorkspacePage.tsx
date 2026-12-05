import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import {
  configQueryKey,
  loadConfig,
  type PlatformConfig,
  platformApiConfigured,
} from '../../integrations/platform'
import { mocksReady } from '../../mocks/ready'
import { formatDayTime } from '../../shared/time'
import { Page } from '../../shared/ui/Page'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { WalletStep } from '../applications/WalletStep'
import { fetchIssuedLabs, fetchRunnerGrants, type LabApplication } from './api'
import { GrantPanel } from './GrantPanel'
import { NewGrantForm } from './NewGrantForm'
import { Problem, SignCard, Step } from './parts'
import { useProgress } from './progress'
import { RunnerSessionProvider, useRunnerSession } from './session'
import s from './Workspace.module.css'

// /lab/workspace: a lab with an issued name, working in the browser with its wallet. The wallet
// signs five things per grant (sign-in, spec, request, report, result); the web runner holds the
// grant key and runs the paid calls.

export function WorkspacePage() {
  const wallet = useWallet()
  // Same cache entry as usePlatformConfig; waits for the sample service worker in mock mode.
  const config = useQuery({
    queryKey: configQueryKey,
    queryFn: () => mocksReady.then(loadConfig),
    enabled: platformApiConfigured(),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: 1,
  })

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
      <RunnerExplainer />

      {!platformApiConfigured() ? (
        <p className="pb-notice" role="status">
          The platform API address is not configured on this site, so the workspace cannot start.
        </p>
      ) : config.isPending ? (
        <p className="pb-hint">Loading the platform configuration…</p>
      ) : config.isError ? (
        <Problem error={config.error} onRetry={() => void config.refetch()} />
      ) : (
        <>
          <WalletStep body="Connect the wallet that holds your lab account. It signs your sign-in, your uploads and the two messages every grant publishes." />
          {wallet.status === 'connected' && wallet.accountId && (
            <LabGate config={config.data} accountId={wallet.accountId} />
          )}
        </>
      )}
    </Page>
  )
}

function RunnerExplainer() {
  return (
    <section className={`pb-card ${s.explainer}`} aria-label="How the web runner works">
      <h2 className="pb-card__title">How this works</h2>
      <p>
        A paid model call has to be signed with the grant's own key, and asking your wallet for
        every call would make the work impossible. So Probono runs a small service, the{' '}
        <strong>web runner</strong>. It creates and keeps one key for each grant you open through
        it, and runs calls when you, signed in as the lab, ask for them.
      </p>
      <ul className={s.list}>
        <li>That key moves only that grant's money.</li>
        <li>It moves it only with the policy signer's signature, and only within the plan.</li>
        <li>
          Your lab's own key never leaves your wallet. The request and the result are published by
          your wallet, so they come from your lab's account.
        </li>
      </ul>
      <p className="pb-hint">
        Per grant you sign five times: sign-in, specification, request, report, result. Each time
        this page first says what you are signing and why.
      </p>
    </section>
  )
}

/** The workspace is for a lab whose issued name points to the wallet's own account. */
function LabGate({ config, accountId }: { config: PlatformConfig; accountId: string }) {
  const labs = useQuery({
    queryKey: ['workspace', 'labs', accountId],
    queryFn: ({ signal }) => fetchIssuedLabs(accountId, signal),
  })
  if (labs.isPending) return <p className="pb-hint">Looking up your lab name…</p>
  if (labs.isError) return <Problem error={labs.error} onRetry={() => void labs.refetch()} />
  const lab = labs.data.find((l) => l.agentAccount === accountId && l.ensName)
  if (!lab) return <NoLab labs={labs.data} accountId={accountId} />
  return (
    <RunnerSessionProvider config={config}>
      <p className={s.labLine} role="status" data-testid="lab-check">
        Lab <strong>{lab.ensName}</strong> points to {accountId}, the account in your wallet.
        Requests and results you publish here will be accepted as the lab's.
      </p>
      <SignedIn config={config} lab={lab} />
    </RunnerSessionProvider>
  )
}

function NoLab({ labs, accountId }: { labs: LabApplication[]; accountId: string }) {
  const elsewhere = labs.filter((l) => l.agentAccount !== accountId)
  return (
    <section className="pb-card" aria-label="No lab for this account">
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
  if (!session.session) {
    return (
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
    )
  }
  return <Workspace config={config} labName={lab.ensName ?? ''} />
}

function Workspace({ config, labName }: { config: PlatformConfig; labName: string }) {
  const { session, withToken, signOut } = useRunnerSession()
  const client = useQueryClient()
  const { progress, save } = useProgress()
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const grants = useQuery({
    queryKey: ['workspace', 'runner-grants', session?.accountId],
    queryFn: ({ signal }) => withToken((token) => fetchRunnerGrants(config, token, signal)),
    refetchInterval: 15_000,
  })

  return (
    <div className={s.workspace}>
      <p className={s.session} role="status">
        Signed in as {session?.accountId}
        {session && ` until ${formatDayTime(session.expiresAt)}`}.{' '}
        <button type="button" className="pb-btn pb-btn--ghost pb-btn--sm" onClick={signOut}>
          Sign out
        </button>
      </p>

      <section aria-label="Your grants" className={s.grants}>
        <div className={s.grantsHead}>
          <h2 className="pb-title">Your grants</h2>
          {!creating && (
            <button
              type="button"
              className="pb-btn pb-btn--primary"
              onClick={() => {
                setCreating(true)
                setSelected(null)
              }}
            >
              New grant
            </button>
          )}
        </div>
        {grants.isPending && <p className="pb-hint">Loading your grants…</p>}
        {grants.isError && <Problem error={grants.error} onRetry={() => void grants.refetch()} />}
        {grants.data && grants.data.length === 0 && !creating && (
          <p className="pb-hint">No grants yet. Open one with New grant.</p>
        )}
        {grants.data && grants.data.length > 0 && (
          <ul className={s.grantList}>
            {grants.data.map((g) => (
              <li key={g.grantId}>
                <button
                  type="button"
                  className={s.grantItem}
                  aria-pressed={selected === g.grantId}
                  onClick={() => {
                    setSelected(g.grantId)
                    setCreating(false)
                  }}
                >
                  <span>{progress[g.grantId]?.draft?.title || g.title || g.grantId}</span>
                  <span className={s.grantState}>{g.state ?? '…'}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {creating && (
        <NewGrantForm
          config={config}
          labName={labName}
          onCancel={() => setCreating(false)}
          onOpened={(grant, draft) => {
            save(grant.grantId, { accountId: grant.accountId, draft })
            setCreating(false)
            setSelected(grant.grantId)
            void client.invalidateQueries({ queryKey: ['workspace', 'runner-grants'] })
          }}
        />
      )}
      {selected && !creating && (
        <GrantPanel
          key={selected}
          config={config}
          labName={labName}
          grantId={selected}
          progress={progress[selected]}
          save={save}
        />
      )}
    </div>
  )
}

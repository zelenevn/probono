import { useMutation, useQuery } from '@tanstack/react-query'
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Link } from 'react-router'
import type { PlatformConfig } from '../../integrations/platform'
import { sha256Hex } from '../../shared/canonical'
import { hashscanAccount, hashscanTransaction } from '../../shared/explorer'
import { formatDay, formatDayTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { ConfirmTransaction, useTransaction } from '../../shared/wallet/ConfirmTransaction'
import type { TopicMessageIntent } from '../../shared/wallet/intents'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { fetchSignerGrant, type SignerGrant, type SignerState, signAndUpload } from './api'
import { CallsPanel, useCalls } from './CallsPanel'
import {
  type LineState,
  Problem,
  RunnerFacts,
  SignCard,
  StateChip,
  Step,
  StepLine,
  UPLOADING,
} from './parts'
import { buildGrantRequest, formatUsdc, type GrantDraft, utf8Bytes } from './plan'
import type { GrantProgress } from './progress'
import { ResultSteps } from './ResultSteps'
import s from './Workspace.module.css'

const STATE_TEXT: Record<SignerState, string> = {
  awaiting_request: 'Waiting for your request to be published.',
  open: 'Donors can contribute until funding closes.',
  active: 'Funded. Calls can be paid within the plan.',
  closed: 'Closed. What was left went back to donors.',
  expired: 'The budget was not raised in time, so every gift goes back to its donor.',
}

export const SIGNER_POLL_MS = 5_000

export function useSignerGrant(config: PlatformConfig, grantId: string) {
  return useQuery({
    queryKey: ['workspace', 'signer', grantId],
    queryFn: ({ signal }) => fetchSignerGrant(config, grantId, signal),
    refetchInterval: (q) =>
      q.state.data?.state === 'closed' || q.state.data?.state === 'expired'
        ? false
        : SIGNER_POLL_MS,
  })
}

type Tab = 'calls' | 'funding' | 'steps'
const DAY_MS = 86_400_000
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Days from now to an epoch-seconds deadline, in words. */
function untilText(at: number): string {
  const days = Math.ceil((at * 1000 - Date.now()) / DAY_MS)
  return days <= 0 ? 'ended' : days === 1 ? 'in 1 day' : `in ${days} days`
}

/**
 * One grant as a dashboard: its state and numbers first, then Calls, Funding and Steps as tabs,
 * with what is left to do and the runner facts beside them. Steps the browser did are kept in
 * `progress`; the grant state comes from the signer.
 */
export function GrantPanel({
  config,
  labName,
  grantId,
  progress,
  save,
}: {
  config: PlatformConfig
  labName: string
  grantId: string
  progress: GrantProgress | undefined
  save: (grantId: string, patch: Partial<GrantProgress>) => void
}) {
  const signer = useSignerGrant(config, grantId)
  const grant = signer.data
  const state = grant?.state
  const calls = useCalls(config, grantId)
  const callCount = calls.data?.length ?? 0
  const accountId = progress?.accountId ?? grant?.account

  // Where the grant stands, step by step: 1 spec, 2 request, 3 funding, 4 calls, 5 result.
  const published =
    Boolean(progress?.requestTx) || (state !== undefined && state !== 'awaiting_request')
  const specDone = Boolean(progress?.spec) || published
  const funded = state === 'active' || state === 'closed'
  const lines: { title: string; state: LineState; detail?: ReactNode; action?: ReactNode }[] = [
    {
      title: 'Specification',
      state: specDone ? 'done' : 'now',
      detail: progress?.spec
        ? `${progress.spec.bytes.toLocaleString('en-US')} bytes, hash signed`
        : specDone
          ? 'Uploaded'
          : 'Sign and upload it',
      action: progress?.spec && <ExtLink href={progress.spec.url}>Open</ExtLink>,
    },
    {
      title: 'Request',
      state: published ? 'done' : specDone ? 'now' : 'next',
      detail: published ? 'Published by your wallet' : 'Publish it from your wallet',
      action: progress?.requestTx && (
        <ExtLink href={hashscanTransaction(progress.requestTx)}>HashScan</ExtLink>
      ),
    },
    {
      title: 'Funding',
      state: funded ? 'done' : state === 'expired' ? 'failed' : state === 'open' ? 'now' : 'next',
      detail: grant?.terms
        ? `${formatUsdc(grant.accepted)} of ${formatUsdc(grant.terms.budget)} USDC from ${plural(grant.contributions.length, 'gift')}`
        : 'Opens with the request',
      action: published && <Link to={`/grants/${grantId}`}>Public page</Link>,
    },
    {
      title: 'Calls',
      state: state === 'closed' ? 'done' : state === 'active' ? 'now' : 'next',
      detail: funded
        ? `${plural(callCount, 'call')}, ${formatUsdc(grant?.spent ?? '0')} USDC spent`
        : 'Once the budget is raised',
      action: state === 'active' && (
        <button
          type="button"
          className="pb-btn pb-btn--ghost pb-btn--sm"
          onClick={() => openTab('calls')}
        >
          Calls tab
        </button>
      ),
    },
    {
      title: 'Result',
      state: state === 'closed' ? 'done' : 'next',
      detail:
        state === 'closed'
          ? `Returned ${formatUsdc(grant?.refunded ?? '0')} USDC to donors`
          : 'Publish it to close the grant',
    },
  ]
  const doneCount = lines.filter((l) => l.state === 'done').length

  const tabs: { value: Tab; label: string; count?: string }[] = [
    ...(funded ? [{ value: 'calls' as const, label: 'Calls', count: String(callCount) }] : []),
    { value: 'funding', label: 'Funding' },
    { value: 'steps', label: 'Steps', count: `${doneCount}/5` },
  ]
  const [picked, setPicked] = useState<Tab | null>(null)
  const preferred: Tab = state === 'active' ? 'calls' : state === 'open' ? 'funding' : 'steps'
  const tab = tabs.some((t) => t.value === picked) && picked ? picked : preferred
  const baseId = useId()
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex((t) => t.value === tab)
    const keys: Record<string, number> = {
      ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }
    const next = keys[event.key]
    if (next === undefined) return
    event.preventDefault()
    const target = tabs[next]
    if (!target) return
    setPicked(target.value)
    tabRefs.current[next]?.focus()
  }
  function openTab(value: Tab) {
    setPicked(value)
    tabRefs.current[tabs.findIndex((t) => t.value === value)]?.focus()
  }

  const deadline = grant?.terms ?? progress?.draft
  const fundingPhase = !state || state === 'awaiting_request' || state === 'open'

  return (
    <div className={s.grant}>
      <p className={s.meta}>
        <StateChip state={state} />
        <HashId value={grantId} label="grant ID" />
        {accountId && (
          <span>
            Grant account <ExtLink href={hashscanAccount(accountId)}>{accountId}</ExtLink>
          </span>
        )}
      </p>

      <dl className={s.stats}>
        <div>
          <dt>Budget</dt>
          <dd>
            {grant?.terms ? formatUsdc(grant.terms.budget) : '—'} <small>USDC</small>
          </dd>
        </div>
        <div>
          <dt>Raised</dt>
          <dd>
            {formatUsdc(grant?.accepted ?? '0')}{' '}
            <small>from {plural(grant?.contributions.length ?? 0, 'gift')}</small>
          </dd>
        </div>
        <div>
          <dt>Spent</dt>
          <dd>
            {formatUsdc(grant?.spent ?? '0')} <small>{plural(callCount, 'call')}</small>
          </dd>
        </div>
        <div>
          <dt>{fundingPhase ? 'Funding closes' : 'Spending ends'}</dt>
          <dd>
            {deadline ? (
              <>
                {formatDay((fundingPhase ? deadline.fundBy : deadline.spendBy) * 1000)}{' '}
                <small>{untilText(fundingPhase ? deadline.fundBy : deadline.spendBy)}</small>
              </>
            ) : (
              '—'
            )}
          </dd>
        </div>
      </dl>
      {signer.isPending && <p className="pb-hint">Reading the grant…</p>}
      {signer.isError && !grant && (
        <Problem error={signer.error} onRetry={() => void signer.refetch()} />
      )}
      {signer.isError && grant && (
        <p className="pb-hint" role="status">
          The last refresh failed; showing the state from {formatDayTime(signer.dataUpdatedAt)}.{' '}
          <button
            type="button"
            className="pb-btn pb-btn--ghost pb-btn--sm"
            onClick={() => void signer.refetch()}
          >
            Retry
          </button>
        </p>
      )}

      <div className={s.dash}>
        <div className={s.dashMain}>
          <div className={s.tabs} role="tablist" aria-label="Grant sections" onKeyDown={onTabKey}>
            {tabs.map((t, i) => (
              <button
                key={t.value}
                ref={(el) => {
                  tabRefs.current[i] = el
                }}
                type="button"
                role="tab"
                id={`${baseId}-${t.value}`}
                aria-selected={tab === t.value}
                aria-controls={`${baseId}-panel`}
                tabIndex={tab === t.value ? 0 : -1}
                className={s.tab}
                onClick={() => setPicked(t.value)}
              >
                {t.label}
                {t.count && <span className={s.tabCount}>{t.count}</span>}
              </button>
            ))}
          </div>
          <div
            className={s.tabPanel}
            role="tabpanel"
            id={`${baseId}-panel`}
            aria-labelledby={`${baseId}-${tab}`}
          >
            {tab === 'calls' && grant && (
              <CallsPanel config={config} grantId={grantId} grant={grant} history={calls} />
            )}
            {tab === 'funding' &&
              (grant ? (
                <Funding grant={grant} />
              ) : (
                <p className="pb-hint">Funding shows here once the grant can be read.</p>
              ))}
            {tab === 'steps' && (
              <div className={s.stepsTab}>
                <div className={s.lines}>
                  {lines.map((l, i) =>
                    // The result step is laid out in full below once it can be done.
                    funded && l.title === 'Result' ? null : (
                      <StepLine key={l.title} n={i + 1} {...l} />
                    ),
                  )}
                </div>
                {progress?.draft && !progress.spec && !published && (
                  <SpecStep
                    grantId={grantId}
                    draft={progress.draft}
                    progress={progress}
                    save={save}
                  />
                )}
                {progress?.draft && progress.spec && !progress.requestTx && !published && (
                  <RequestStep
                    config={config}
                    labName={labName}
                    draft={progress.draft}
                    progress={progress}
                    save={save}
                  />
                )}
                {!progress?.draft && state === 'awaiting_request' && (
                  <p className="pb-notice">
                    This grant was opened in another browser, or this browser’s saved draft was
                    cleared. Its request can only be published from the browser that holds the
                    draft.
                  </p>
                )}
                {funded && grant && (
                  <ResultSteps
                    config={config}
                    grantId={grantId}
                    grant={grant}
                    progress={progress}
                    save={save}
                  />
                )}
              </div>
            )}
          </div>
        </div>

        <aside className={s.aside} aria-label="Grant progress">
          {state === 'active' && (
            <section className={s.finish}>
              <h2 className="pb-card__title">Finish with the result</h2>
              <p className="pb-hint">
                Publishing it stops further calls and returns the unspent{' '}
                {formatUsdc(grant?.balance ?? '0')} USDC to donors.
              </p>
              {tab !== 'steps' && (
                <p>
                  <button
                    type="button"
                    className="pb-btn pb-btn--secondary"
                    onClick={() => openTab('steps')}
                  >
                    Go to the result
                  </button>
                </p>
              )}
            </section>
          )}
          <section aria-labelledby={`${baseId}-progress`}>
            <h2 id={`${baseId}-progress`} className={s.asideTitle}>
              Progress <span>{doneCount} of 5</span>
            </h2>
            <div className={`${s.lines} ${s.linesCompact}`}>
              {lines.map((l, i) => (
                <StepLine key={l.title} n={i + 1} title={l.title} state={l.state} />
              ))}
            </div>
          </section>
          <RunnerFacts />
        </aside>
      </div>
    </div>
  )
}

function Funding({ grant }: { grant: SignerGrant }) {
  const share = `${window.location.origin}/grants/${grant.grantId}`
  return (
    <div className={s.funding}>
      <p className={s.stateLine}>{STATE_TEXT[grant.state]}</p>
      {grant.terms && (
        <p className="pb-hint">
          Funding closes {formatDayTime(grant.terms.fundBy * 1000)}; spending ends{' '}
          {formatDayTime(grant.terms.spendBy * 1000)}.
        </p>
      )}
      <h3 className={s.sub}>Gifts</h3>
      {grant.contributions.length === 0 ? (
        <p className="pb-hint">
          None yet. They appear here as donors send USDC to the grant account.
        </p>
      ) : (
        <ul className={s.rows}>
          {grant.contributions.map((c) => (
            <li key={c.transactionId}>
              <span>
                <strong>{formatUsdc(c.accepted)} USDC</strong> from{' '}
                <span className="mono">{c.contributor}</span>
              </span>
              <ExtLink href={hashscanTransaction(c.transactionId)}>
                {toDisplayTxId(c.transactionId)}
              </ExtLink>
            </li>
          ))}
        </ul>
      )}
      {grant.returns.length > 0 && (
        <>
          <h3 className={s.sub}>Returned to donors</h3>
          <ul className={s.rows}>
            {grant.returns.map((r) => (
              <li key={r.transactionId}>
                <span>
                  {r.credits.map((c) => `${formatUsdc(c.amount)} USDC to ${c.account}`).join(', ')}
                  {r.kind ? ` (${r.kind})` : ''}
                </span>
                <ExtLink href={hashscanTransaction(r.transactionId)}>
                  {toDisplayTxId(r.transactionId)}
                </ExtLink>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className={s.share}>
        Share the public grant page with donors:{' '}
        <Link to={`/grants/${grant.grantId}`}>{share}</Link>
      </p>
    </div>
  )
}

/** Step 1: upload the spec bytes with an upload signature. */
function SpecStep({
  grantId,
  draft,
  progress,
  save,
}: {
  grantId: string
  draft: GrantDraft
  progress: GrantProgress
  save: (grantId: string, patch: Partial<GrantProgress>) => void
}) {
  const wallet = useWallet()
  // Encoded once per spec text, not on every poll re-render.
  const bytes = useMemo(() => utf8Bytes(draft.spec), [draft.spec])
  const [digest, setDigest] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void sha256Hex(bytes).then((h) => live && setDigest(h))
    return () => {
      live = false
    }
  }, [bytes])
  const [signed, setSigned] = useState(false)
  const upload = useMutation({
    mutationFn: async () => {
      setSigned(false)
      const sha256 = digest ?? (await sha256Hex(bytes))
      return signAndUpload(wallet, 'spec', grantId, bytes, sha256, () => setSigned(true))
    },
    onSuccess: (spec) => save(grantId, { spec }),
  })

  return (
    <Step n={1} title="Specification" done={Boolean(progress.spec)}>
      {progress.spec ? (
        <p>
          Uploaded {progress.spec.bytes.toLocaleString('en-US')} bytes:{' '}
          <ExtLink href={progress.spec.url}>{progress.spec.url}</ExtLink>{' '}
          <HashId value={progress.spec.sha256} label="specification SHA-256" />
        </p>
      ) : (
        <>
          <SignCard
            what="A Probono upload: your specification's SHA-256 for this grant."
            why="The platform hosts the text only if your lab account signs its exact hash, so donors can check that the file they read is the one the request names."
            rows={[
              ['Kind', 'spec'],
              ['Grant', grantId],
              ['Size', `${bytes.length.toLocaleString('en-US')} bytes`],
              ['SHA-256', digest ?? '…'],
            ]}
            busy={upload.isPending}
            busyLabel={signed ? UPLOADING : undefined}
            label="Sign and upload the specification"
            onSign={() => upload.mutate()}
          />
          <Problem error={upload.error} />
        </>
      )}
    </Step>
  )
}

/** Step 2: build grant.request and publish it from the wallet to the request feed. */
function RequestStep({
  config,
  labName,
  draft,
  progress,
  save,
}: {
  config: PlatformConfig
  labName: string
  draft: GrantDraft
  progress: GrantProgress
  save: (grantId: string, patch: Partial<GrantProgress>) => void
}) {
  const wallet = useWallet()
  const { grantId, spec, accountId } = progress
  const [showJson, setShowJson] = useState(false)
  const tx = useTransaction((sent) => save(grantId, { requestTx: sent.transactionId }))
  if (!spec || !accountId) return null
  // A draft restored after a reload may be past its funding deadline: such a request would be
  // dead on arrival, so it is not published.
  if (!progress.requestTx && draft.fundBy <= Date.now() / 1000) {
    return (
      <Step n={2} title="Request">
        <p className="pb-error" role="alert">
          The funding deadline in this draft has passed, so the request would expire at once. Open a
          new grant with new dates; nothing was published for this one.
        </p>
      </Step>
    )
  }
  const built = buildGrantRequest({
    grantId,
    lab: labName,
    title: draft.title,
    specUri: spec.url,
    specHash: spec.sha256,
    plan: draft.plan,
    fundBy: draft.fundBy,
    spendBy: draft.spendBy,
    account: accountId,
  })
  if (!built.ok) {
    return (
      <Step n={2} title="Request">
        <p className="pb-error" role="alert">
          The request cannot be published: {built.error}
        </p>
      </Step>
    )
  }
  const intent: TopicMessageIntent = {
    kind: 'topicMessage',
    topicId: config.topics.requestFeed,
    message: built.bytes,
    label: `Grant request for ${grantId}`,
  }
  return (
    <Step n={2} title="Request" done={Boolean(progress.requestTx)}>
      <p className="pb-hint">
        Sent from <strong>{wallet.accountId}</strong>, the account {labName} points to. A request
        counts only when the lab’s own account publishes it, so your wallet sends it.
      </p>
      <p>
        Budget {formatUsdc(built.message.budget)} USDC over {built.message.plan.length} plan line
        {built.message.plan.length === 1 ? '' : 's'}.{' '}
        <button
          type="button"
          className="pb-btn pb-btn--ghost pb-btn--sm"
          onClick={() => setShowJson((v) => !v)}
        >
          {showJson ? 'Hide the message' : 'Show the message'}
        </button>
      </p>
      {showJson && <pre className={s.json}>{new TextDecoder().decode(built.bytes)}</pre>}
      <ConfirmTransaction
        intent={intent}
        why="This publishes your grant request on Hedera, where donors read it. Payments from the grant are then held to its plan and budget."
        phase={progress.requestTx ? 'sent' : tx.phase}
        error={tx.error}
        tx={tx.tx ?? (progress.requestTx ? { transactionId: progress.requestTx } : null)}
        confirmLabel="Publish the request"
        onConfirm={() => void tx.send(intent)}
      />
    </Step>
  )
}

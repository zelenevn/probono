import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import type { PlatformConfig } from '../../integrations/platform'
import { sha256Hex } from '../../shared/canonical'
import { hashscanAccount, hashscanTransaction } from '../../shared/explorer'
import { pageDomain, uploadMessage } from '../../shared/signing/message'
import { formatDayTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { ConfirmTransaction, useTransaction } from '../../shared/wallet/ConfirmTransaction'
import type { TopicMessageIntent } from '../../shared/wallet/intents'
import { useWallet } from '../../shared/wallet/WalletProvider'
import {
  checkStored,
  fetchSignerGrant,
  type SignerGrant,
  type SignerState,
  uploadFile,
} from './api'
import { CallsPanel } from './CallsPanel'
import { Problem, SignCard, Step } from './parts'
import {
  buildGrantRequest,
  formatUsdc,
  type GrantDraft,
  MAX_UPLOAD_BYTES,
  toBase64,
  utf8Bytes,
} from './plan'
import type { GrantProgress } from './progress'
import { ResultSteps } from './ResultSteps'
import s from './Workspace.module.css'

const STATE_TEXT: Record<SignerState, string> = {
  awaiting_request: 'Opened. The signer is waiting for the request on the topic.',
  open: 'Open for funding. Donors can contribute until funding closes.',
  active: 'Funded. Calls can be paid within the plan.',
  closed: 'Closed. The signer returned what was left to donors.',
  expired: 'Expired: the budget was not raised in time; contributions were returned.',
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

/**
 * One grant: upload the spec, publish the request, wait for funding, make calls, publish the
 * result. Steps the browser did are kept in `progress`; the grant state comes from the signer.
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
  const state = signer.data?.state

  return (
    <div className={s.panel}>
      <header className={s.panelHead}>
        <p className="pb-eyebrow">Grant</p>
        <h2 className="pb-title">
          {progress?.draft?.title || signer.data?.terms?.title || grantId}
        </h2>
        <p className={s.meta}>
          <HashId value={grantId} label="grant ID" />
          {progress?.accountId && (
            <>
              {' '}
              Grant account{' '}
              <ExtLink href={hashscanAccount(progress.accountId)}>{progress.accountId}</ExtLink>
            </>
          )}
        </p>
      </header>

      {progress?.draft && (
        <>
          <SpecStep grantId={grantId} draft={progress.draft} progress={progress} save={save} />
          {progress.spec && (
            <RequestStep
              config={config}
              labName={labName}
              draft={progress.draft}
              progress={progress}
              save={save}
            />
          )}
        </>
      )}
      {!progress?.draft && state === 'awaiting_request' && (
        <p className="pb-notice">
          This grant was opened in another browser or before a reload cleared its draft. Its request
          can only be published from where the draft is.
        </p>
      )}

      <Step n={6} title="Funding" done={state === 'active' || state === 'closed'}>
        {signer.isPending && <p className="pb-hint">Reading the grant from the policy signer…</p>}
        {signer.isError && !signer.data && (
          <Problem error={signer.error} onRetry={() => void signer.refetch()} />
        )}
        {signer.data && <Funding grant={signer.data} />}
        {signer.isError && signer.data && (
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
      </Step>

      {state === 'active' && signer.data && (
        <CallsPanel config={config} grantId={grantId} grant={signer.data} />
      )}
      {(state === 'active' || state === 'closed') && signer.data && (
        <ResultSteps
          config={config}
          grantId={grantId}
          grant={signer.data}
          progress={progress}
          save={save}
        />
      )}
    </div>
  )
}

function Funding({ grant }: { grant: SignerGrant }) {
  const share = `${window.location.origin}/grants/${grant.grantId}`
  const budget = grant.terms?.budget
  return (
    <>
      <p className={s.state} data-state={grant.state} data-testid="signer-state">
        <strong>{grant.state}</strong> {STATE_TEXT[grant.state]}
      </p>
      <dl className="pb-facts">
        <div>
          <dt>Budget</dt>
          <dd>{budget ? `${formatUsdc(budget)} USDC` : 'Set by the request'}</dd>
        </div>
        <div>
          <dt>Raised</dt>
          <dd>{formatUsdc(grant.accepted)} USDC</dd>
        </div>
        <div>
          <dt>Spent</dt>
          <dd>{formatUsdc(grant.spent)} USDC</dd>
        </div>
        <div>
          <dt>Returned to donors</dt>
          <dd>{formatUsdc(grant.refunded)} USDC</dd>
        </div>
        {grant.terms && (
          <div className="pb-facts__wide">
            <dt>Deadlines</dt>
            <dd>
              Funding closes {formatDayTime(grant.terms.fundBy * 1000)}; spending ends{' '}
              {formatDayTime(grant.terms.spendBy * 1000)}
            </dd>
          </div>
        )}
      </dl>
      <h4 className={s.sub}>Contributions</h4>
      {grant.contributions.length === 0 ? (
        <p className="pb-hint">
          None yet. They appear here as donors send USDC to the grant account.
        </p>
      ) : (
        <ul className={s.list}>
          {grant.contributions.map((c) => (
            <li key={c.transactionId}>
              {formatUsdc(c.accepted)} USDC from {c.contributor} ·{' '}
              <ExtLink href={hashscanTransaction(c.transactionId)}>
                {toDisplayTxId(c.transactionId)}
              </ExtLink>
            </li>
          ))}
        </ul>
      )}
      {grant.returns.length > 0 && (
        <>
          <h4 className={s.sub}>Returned by the signer</h4>
          <ul className={s.list}>
            {grant.returns.map((r) => (
              <li key={r.transactionId}>
                {r.credits.map((c) => `${formatUsdc(c.amount)} USDC to ${c.account}`).join(', ')}
                {r.kind ? ` (${r.kind})` : ''} ·{' '}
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
    </>
  )
}

/** Step 4: upload the spec bytes with an upload signature. */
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
  const bytes = utf8Bytes(draft.spec)
  const [digest, setDigest] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void sha256Hex(utf8Bytes(draft.spec)).then((h) => live && setDigest(h))
    return () => {
      live = false
    }
  }, [draft.spec])
  const upload = useMutation({
    mutationFn: async () => {
      const accountId = wallet.accountId
      if (!accountId) throw new Error('Connect your wallet first.')
      if (bytes.length > MAX_UPLOAD_BYTES) throw new Error('The specification is larger than 1 MB.')
      const sha256 = await sha256Hex(bytes)
      const message = uploadMessage({
        domain: pageDomain(),
        accountId,
        kind: 'spec',
        grantId,
        sha256,
      })
      const { signatureMap } = await wallet.signMessage(message)
      const uploaded = await uploadFile('spec', grantId, {
        accountId,
        message,
        signatureMap,
        contentBase64: toBase64(bytes),
      })
      // Publish only a hash of the bytes this browser hashed and signed.
      return checkStored(uploaded, sha256, bytes.length)
    },
    onSuccess: (spec) => save(grantId, { spec }),
  })

  return (
    <Step n={4} title="Specification" done={Boolean(progress.spec)}>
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
            label="Sign and upload the specification"
            onSign={() => upload.mutate()}
          />
          <Problem error={upload.error} />
        </>
      )}
    </Step>
  )
}

/** Step 5: build grant.request and publish it from the wallet to the request feed. */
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
      <Step n={5} title="Request">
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
      <Step n={5} title="Request">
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
    label: `grant.request for ${grantId}`,
  }
  return (
    <Step n={5} title="Request" done={Boolean(progress.requestTx)}>
      <p className="pb-hint">
        Sent from <strong>{wallet.accountId}</strong>, the account {labName} points to. Donors and
        the signer accept a request only from the lab's own account, so your wallet publishes it,
        not the web runner.
      </p>
      <p>
        Budget {formatUsdc(built.message.budget)} USDC over {built.message.plan.length} plan line
        {built.message.plan.length === 1 ? '' : 's'}, {built.bytes.length} bytes of canonical JSON.{' '}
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
        why="This posts your grant request on the public request feed. Donors read it there, and the signer takes the plan and budget from it."
        phase={progress.requestTx ? 'sent' : tx.phase}
        error={tx.error}
        tx={tx.tx ?? (progress.requestTx ? { transactionId: progress.requestTx } : null)}
        confirmLabel="Publish the request"
        onConfirm={() => void tx.send(intent)}
      />
    </Step>
  )
}

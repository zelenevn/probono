import { useMutation } from '@tanstack/react-query'
import type { PlatformConfig } from '../../integrations/platform'
import { sha256Hex } from '../../shared/canonical'
import { pageDomain, uploadMessage } from '../../shared/signing/message'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { ConfirmTransaction, useTransaction } from '../../shared/wallet/ConfirmTransaction'
import type { TopicMessageIntent } from '../../shared/wallet/intents'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { checkStored, fetchReport, type SignerGrant, uploadFile } from './api'
import { Problem, SignCard, Step } from './parts'
import { buildGrantResult, formatUsdc, MAX_UPLOAD_BYTES, toBase64 } from './plan'
import type { GrantProgress } from './progress'
import { useRunnerSession } from './session'
import s from './Workspace.module.css'

// Step 8: the web runner renders the report of the calls; the wallet signs its hash for the
// upload, then publishes grant.result on the request feed. The signer then returns what is left
// to donors and closes the grant.

export function ResultSteps({
  config,
  grantId,
  grant,
  progress,
  save,
}: {
  config: PlatformConfig
  grantId: string
  grant: SignerGrant
  progress: GrantProgress | undefined
  save: (grantId: string, patch: Partial<GrantProgress>) => void
}) {
  const wallet = useWallet()
  const { withToken } = useRunnerSession()

  const report = useMutation({
    mutationFn: async () => {
      const bytes = await withToken((token) => fetchReport(config, token, grantId))
      if (bytes.length > MAX_UPLOAD_BYTES) throw new Error('The report is larger than 1 MB.')
      return { bytes, sha256: await sha256Hex(bytes) }
    },
  })
  const upload = useMutation({
    mutationFn: async () => {
      const accountId = wallet.accountId
      const ready = report.data
      if (!accountId || !ready) throw new Error('Prepare the report first.')
      const message = uploadMessage({
        domain: pageDomain(),
        accountId,
        kind: 'report',
        grantId,
        sha256: ready.sha256,
      })
      const { signatureMap } = await wallet.signMessage(message)
      const uploaded = await uploadFile('report', grantId, {
        accountId,
        message,
        signatureMap,
        contentBase64: toBase64(ready.bytes),
      })
      // Publish only a hash of the bytes this browser hashed and signed.
      return checkStored(uploaded, ready.sha256, ready.bytes.length)
    },
    onSuccess: (uploaded) => save(grantId, { report: uploaded }),
  })
  const tx = useTransaction((sent) => save(grantId, { resultTx: sent.transactionId }))

  const uploaded = progress?.report
  const closed = grant.state === 'closed'

  if (closed && !uploaded) {
    return (
      <Step n={8} title="Result" done>
        <p>The grant is closed. Spent {formatUsdc(grant.spent)} USDC.</p>
      </Step>
    )
  }

  const built = uploaded
    ? buildGrantResult({ grantId, resultUri: uploaded.url, resultHash: uploaded.sha256 })
    : null
  const intent: TopicMessageIntent | null =
    built?.ok === true
      ? {
          kind: 'topicMessage',
          topicId: config.topics.requestFeed,
          message: built.bytes,
          label: `grant.result for ${grantId}`,
        }
      : null

  return (
    <Step n={8} title="Result" done={closed}>
      <p className="pb-hint">
        Publish the result when the work is done. After that no more calls are paid, and the signer
        returns the unspent {formatUsdc(grant.balance)} USDC to donors.
      </p>
      {!uploaded && (
        <>
          {!report.data ? (
            <p>
              <button
                type="button"
                className="pb-btn pb-btn--secondary"
                disabled={report.isPending}
                onClick={() => report.mutate()}
              >
                {report.isPending ? 'Preparing…' : 'Prepare the report'}
              </button>
            </p>
          ) : (
            <SignCard
              what="A Probono upload: the report's SHA-256 for this grant."
              why="The platform hosts the report only if your lab account signs its exact hash; the result message then points donors to these bytes."
              rows={[
                ['Kind', 'report'],
                ['Grant', grantId],
                ['Size', `${report.data.bytes.length.toLocaleString('en-US')} bytes`],
                ['SHA-256', report.data.sha256],
              ]}
              busy={upload.isPending}
              label="Sign and upload the report"
              onSign={() => upload.mutate()}
            />
          )}
          <Problem error={report.error} onRetry={() => report.mutate()} />
          <Problem error={upload.error} />
        </>
      )}
      {uploaded && (
        <p>
          Report: <ExtLink href={uploaded.url}>{uploaded.url}</ExtLink>{' '}
          <HashId value={uploaded.sha256} label="report SHA-256" />
        </p>
      )}
      {built && !built.ok && (
        <p className="pb-error" role="alert">
          The result cannot be published: {built.error}
        </p>
      )}
      {intent && (
        <ConfirmTransaction
          intent={intent}
          why="This posts grant.result from your lab account. The signer then stops paying calls, returns the rest to donors and closes the grant."
          phase={progress?.resultTx ? 'sent' : tx.phase}
          error={tx.error}
          tx={tx.tx ?? (progress?.resultTx ? { transactionId: progress.resultTx } : null)}
          confirmLabel="Publish the result"
          onConfirm={() => void tx.send(intent)}
        />
      )}
      {progress?.resultTx && (
        <p className={s.state} data-state={grant.state} role="status">
          {closed
            ? `Closed by the signer. Spent ${formatUsdc(grant.spent)} USDC; returned ${formatUsdc(grant.refunded)} USDC to donors.`
            : 'Waiting for the signer to return the rest and close the grant…'}
        </p>
      )}
    </Step>
  )
}

import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import type { PlatformConfig } from '../../integrations/platform'
import { sha256Hex } from '../../shared/canonical'
import { BusyButton } from '../../shared/ui/BusyButton'
import { ExtLink } from '../../shared/ui/ExtLink'
import { HashId } from '../../shared/ui/HashId'
import { ConfirmTransaction, useTransaction } from '../../shared/wallet/ConfirmTransaction'
import type { TopicMessageIntent } from '../../shared/wallet/intents'
import { useWallet } from '../../shared/wallet/WalletProvider'
import { fetchReport, type SignerGrant, signAndUpload } from './api'
import { Problem, SignCard, Step, UPLOADING } from './parts'
import { buildGrantResult, formatUsdc, MAX_UPLOAD_BYTES } from './plan'
import type { GrantProgress } from './progress'
import { useRunnerSession } from './session'
import s from './Workspace.module.css'

// Step 5: the web runner renders the report of the calls; the wallet signs its hash for the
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
  const [signed, setSigned] = useState(false)
  const upload = useMutation({
    mutationFn: async () => {
      const ready = report.data
      if (!ready) throw new Error('Prepare the report first.')
      setSigned(false)
      return signAndUpload(wallet, 'report', grantId, ready.bytes, ready.sha256, () =>
        setSigned(true),
      )
    },
    onSuccess: (uploaded) => save(grantId, { report: uploaded }),
  })
  const tx = useTransaction((sent) => save(grantId, { resultTx: sent.transactionId }))

  const uploaded = progress?.report
  const closed = grant.state === 'closed'

  if (closed && !uploaded) {
    return (
      <Step n={5} title="Result" done>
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
          label: `Result for ${grantId}`,
        }
      : null

  return (
    <Step n={5} title="Result" done={closed}>
      <p className="pb-hint">Publish the result when the work is done.</p>
      {!uploaded && (
        <>
          {!report.data ? (
            <p>
              <BusyButton
                className="pb-btn pb-btn--secondary"
                busy={report.isPending}
                busyLabel="Preparing the report…"
                onClick={() => report.mutate()}
              >
                Prepare the report
              </BusyButton>
            </p>
          ) : (
            <SignCard
              what="A Probono upload: the report's SHA-256 for this grant."
              why="The platform hosts the report only if your lab account signs its exact hash. The result then points donors to this file."
              rows={[
                ['Kind', 'report'],
                ['Grant', grantId],
                ['Size', `${report.data.bytes.length.toLocaleString('en-US')} bytes`],
                ['SHA-256', report.data.sha256],
              ]}
              busy={upload.isPending}
              busyLabel={signed ? UPLOADING : undefined}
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
          why="This publishes the result from your lab account. Then no more calls are paid, what is left goes back to donors, and the grant closes."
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
            ? `Closed. Spent ${formatUsdc(grant.spent)} USDC; returned ${formatUsdc(grant.refunded)} USDC to donors.`
            : 'Returning what is left to donors and closing the grant…'}
        </p>
      )}
    </Step>
  )
}

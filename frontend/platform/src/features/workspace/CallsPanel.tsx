import { type UseQueryResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState } from 'react'
import type { PlatformConfig } from '../../integrations/platform'
import { hashscanTransaction } from '../../shared/explorer'
import { formatDayTime } from '../../shared/time'
import { toDisplayTxId } from '../../shared/txid'
import { BusyButton } from '../../shared/ui/BusyButton'
import { ExtLink } from '../../shared/ui/ExtLink'
import { type CallRecord, type CallResult, fetchCalls, makeCall, type SignerGrant } from './api'
import { Problem } from './parts'
import { formatUsdc, MAX_PROMPT, remaining } from './plan'
import { rereadReceipts } from './receipts'
import { useRunnerSession } from './session'
import s from './Workspace.module.css'

// Paid model calls through the web runner, while the grant is active. The runner signs each
// payment with the grant key; the signer countersigns only within the plan.

/** The grant's calls, newest first, read with the runner session. */
export function useCalls(config: PlatformConfig, grantId: string) {
  const { withToken } = useRunnerSession()
  return useQuery({
    queryKey: ['workspace', 'calls', grantId],
    queryFn: ({ signal }) => withToken((token) => fetchCalls(config, token, grantId, signal)),
  })
}

export function CallsPanel({
  config,
  grantId,
  grant,
  history,
}: {
  config: PlatformConfig
  grantId: string
  grant: SignerGrant
  history: UseQueryResult<CallRecord[]>
}) {
  const id = useId()
  const { withToken } = useRunnerSession()
  const client = useQueryClient()
  const plan = grant.terms?.plan ?? []
  const [lineIndex, setLineIndex] = useState(0)
  const [prompt, setPrompt] = useState('')
  const [last, setLast] = useState<CallResult | null>(null)
  const cancelRereads = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelRereads.current?.(), [])

  const call = useMutation({
    mutationFn: () => {
      const line = plan[lineIndex]
      if (!line) throw new Error('Choose a plan line.')
      return withToken((token) =>
        makeCall(config, token, grantId, {
          providerName: line.provider,
          model: line.model,
          prompt,
        }),
      )
    },
    onSuccess: (result) => {
      setLast(result)
      setPrompt('')
      void client.invalidateQueries({ queryKey: ['workspace', 'calls', grantId] })
      void client.invalidateQueries({ queryKey: ['workspace', 'signer', grantId] })
      // The receipt lands on the topic a few seconds after the answer: read the history again.
      cancelRereads.current?.()
      cancelRereads.current = rereadReceipts(
        result.callId,
        async () => (await history.refetch()).data,
      )
    },
  })

  const left = remaining(grant.terms?.budget, grant.spent)
  const tooLong = prompt.length > MAX_PROMPT
  const calls = history.data ?? []
  // The answer just paid for, until the history read catches up with it.
  const pending = last && !calls.some((c) => c.callId === last.callId) ? last : null

  return (
    <div className={s.calls}>
      {grant.state === 'active' ? (
        <form
          className={s.callForm}
          onSubmit={(e) => {
            e.preventDefault()
            if (call.isPending || !prompt.trim() || tooLong) return
            call.mutate()
          }}
        >
          <div className={s.callRow}>
            <label className={s.inline}>
              <span className="pb-label">Plan line</span>
              <select
                className="pb-input"
                value={lineIndex}
                onChange={(e) => setLineIndex(Number(e.target.value))}
              >
                {plan.map((l, i) => (
                  <option key={`${l.provider}/${l.model}`} value={i}>
                    {l.model} · {formatUsdc(l.unitPrice)} USDC per call
                  </option>
                ))}
              </select>
            </label>
            <p className={s.budget} data-testid="remaining">
              <span className="pb-label">Left to spend</span>
              <strong>{left === null ? '—' : `${formatUsdc(left)} USDC`}</strong>
            </p>
          </div>
          <label className={s.inline} htmlFor={`${id}-prompt`}>
            <span className="pb-label">Prompt</span>
          </label>
          <textarea
            id={`${id}-prompt`}
            className="pb-input"
            rows={4}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            aria-describedby={`${id}-count`}
          />
          <div className={s.callSubmit}>
            <p id={`${id}-count`} className={tooLong ? 'pb-error' : 'pb-hint'}>
              {prompt.length.toLocaleString('en-US')} of {MAX_PROMPT.toLocaleString('en-US')}{' '}
              characters · no wallet signature
            </p>
            <BusyButton
              type="submit"
              className="pb-btn pb-btn--primary"
              busy={call.isPending}
              busyLabel="Waiting for the model…"
              disabled={!call.isPending && (!prompt.trim() || tooLong || plan.length === 0)}
            >
              Run the call
            </BusyButton>
          </div>
          <Problem error={call.error} />
        </form>
      ) : (
        <p className="pb-hint">The grant is {grant.state}; no more calls can be paid from it.</p>
      )}

      <h3 className={s.sub}>{calls.length > 0 ? `Answers · ${calls.length}` : 'Answers'}</h3>
      {history.isPending && <p className="pb-hint">Loading the calls…</p>}
      {history.isError && !history.data && (
        <Problem error={history.error} onRetry={() => void history.refetch()} />
      )}
      {pending && (
        <AnswerCard
          testId="call-answer"
          fresh
          model={null}
          prompt={null}
          answer={pending.answer}
          amount={pending.amount}
          transactionId={pending.transactionId}
          receipt={pending.receipt}
        />
      )}
      {history.data && calls.length === 0 && !pending && (
        <p className="pb-hint">No calls yet. Answers appear here with their payment.</p>
      )}
      {calls.length > 0 && (
        <ol className={s.answers}>
          {calls.map((c) => (
            <li key={c.callId}>
              <AnswerCard
                testId={c.callId === last?.callId ? 'call-answer' : undefined}
                fresh={c.callId === last?.callId}
                model={c.model}
                prompt={c.prompt}
                answer={c.answer}
                outcome={c.outcome}
                amount={c.amount}
                transactionId={c.transactionId}
                receipt={c.receipt}
                at={c.createdAt}
              />
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

function AnswerCard({
  testId,
  fresh,
  model,
  prompt,
  answer,
  outcome,
  amount,
  transactionId,
  receipt,
  at,
}: {
  testId?: string
  fresh?: boolean
  model: string | null
  prompt: string | null
  answer: string | null
  outcome?: string
  amount: string
  transactionId: string
  receipt: string
  at?: string
}) {
  return (
    <article className={s.answer} data-fresh={fresh || undefined} data-testid={testId}>
      {prompt && <p className={s.prompt}>{prompt}</p>}
      {answer === null ? (
        <p className="pb-hint">No answer ({outcome ?? 'not answered'}).</p>
      ) : (
        <p className={s.answerText}>{answer}</p>
      )}
      <p className={s.answerMeta}>
        {fresh && <span className={s.fresh}>Just paid</span>}
        {model && <span>{model}</span>}
        <span>{formatUsdc(amount)} USDC</span>
        {at && <span>{formatDayTime(Date.parse(at))}</span>}
        <span
          data-receipt={receipt}
          title={
            receipt === 'pending'
              ? 'The provider posts the receipt a few seconds after the answer.'
              : undefined
          }
        >
          receipt {receipt}
        </span>
        <ExtLink href={hashscanTransaction(transactionId)}>{toDisplayTxId(transactionId)}</ExtLink>
      </p>
    </article>
  )
}

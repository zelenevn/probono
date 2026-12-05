import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import type { PlatformConfig } from '../../integrations/platform'
import { hashscanTransaction } from '../../shared/explorer'
import { toDisplayTxId } from '../../shared/txid'
import { ExtLink } from '../../shared/ui/ExtLink'
import { type CallResult, fetchCalls, makeCall, type SignerGrant } from './api'
import { Problem, Step } from './parts'
import { formatUsdc, MAX_PROMPT, remaining } from './plan'
import { useRunnerSession } from './session'
import s from './Workspace.module.css'

// Step 7: paid model calls through the web runner, while the grant is active. The runner signs
// each payment with the grant key; the signer countersigns only within the plan.

export function CallsPanel({
  config,
  grantId,
  grant,
}: {
  config: PlatformConfig
  grantId: string
  grant: SignerGrant
}) {
  const id = useId()
  const { withToken } = useRunnerSession()
  const client = useQueryClient()
  const plan = grant.terms?.plan ?? []
  const [lineIndex, setLineIndex] = useState(0)
  const [prompt, setPrompt] = useState('')
  const [last, setLast] = useState<CallResult | null>(null)

  const history = useQuery({
    queryKey: ['workspace', 'calls', grantId],
    queryFn: ({ signal }) => withToken((token) => fetchCalls(config, token, grantId, signal)),
  })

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
      void client.invalidateQueries({ queryKey: ['workspace', 'calls', grantId] })
      void client.invalidateQueries({ queryKey: ['workspace', 'signer', grantId] })
    },
  })

  const left = remaining(grant.terms?.budget, grant.spent)
  const tooLong = prompt.length > MAX_PROMPT

  return (
    <Step n={7} title="Calls">
      <p className={s.budget} data-testid="remaining">
        Remaining budget: <strong>{left === null ? '—' : `${formatUsdc(left)} USDC`}</strong> of{' '}
        {grant.terms ? `${formatUsdc(grant.terms.budget)} USDC` : '—'}
      </p>
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault()
          if (!prompt.trim() || tooLong) return
          call.mutate()
        }}
      >
        <label className={s.inline}>
          <span className="pb-label">Plan line</span>
          <select
            className="pb-input"
            value={lineIndex}
            onChange={(e) => setLineIndex(Number(e.target.value))}
          >
            {plan.map((l, i) => (
              <option key={`${l.provider}/${l.model}`} value={i}>
                {l.model} on {l.provider} · {formatUsdc(l.unitPrice)} USDC per call
              </option>
            ))}
          </select>
        </label>
        <label className={s.inline} htmlFor={`${id}-prompt`}>
          <span className="pb-label">Prompt</span>
        </label>
        <textarea
          id={`${id}-prompt`}
          className="pb-input"
          rows={5}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          aria-describedby={`${id}-count`}
        />
        <p id={`${id}-count`} className={tooLong ? 'pb-error' : 'pb-hint'}>
          {prompt.length.toLocaleString('en-US')} of {MAX_PROMPT.toLocaleString('en-US')} characters
        </p>
        <p className={s.actions}>
          <button
            type="submit"
            className="pb-btn pb-btn--primary"
            disabled={call.isPending || !prompt.trim() || tooLong || plan.length === 0}
          >
            {call.isPending ? 'Calling and paying…' : 'Run the call'}
          </button>
        </p>
        <p className="pb-hint">
          No wallet signature: the web runner pays from the grant account with the grant key, and
          the signer approves only calls inside the plan.
        </p>
      </form>
      <Problem error={call.error} />
      {last && (
        <article className={s.answer} aria-label="Answer" data-testid="call-answer">
          <p className="pb-eyebrow">Answer</p>
          <p className={s.answerText}>{last.answer}</p>
          <p className="pb-hint">
            Paid {formatUsdc(last.amount)} USDC ·{' '}
            <ExtLink href={hashscanTransaction(last.transactionId)}>
              {toDisplayTxId(last.transactionId)}
            </ExtLink>{' '}
            · receipt {last.receipt}
          </p>
        </article>
      )}

      <h4 className={s.sub}>History</h4>
      {history.isPending && <p className="pb-hint">Loading the calls…</p>}
      {history.isError && <Problem error={history.error} onRetry={() => void history.refetch()} />}
      {history.data && history.data.length === 0 && (
        <p className="pb-hint">No calls yet on this grant.</p>
      )}
      {history.data && history.data.length > 0 && (
        <ul className={s.list}>
          {history.data.map((c) => (
            <li key={c.callId} className={s.historyItem}>
              <details>
                <summary>
                  {c.model} · {formatUsdc(c.amount)} USDC · receipt {c.receipt}
                </summary>
                <p className={s.prompt}>{c.prompt}</p>
                {c.answer === null ? (
                  <p className="pb-hint">No answer ({c.outcome ?? 'not answered'}).</p>
                ) : (
                  <p className={s.answerText}>{c.answer}</p>
                )}
                <ExtLink href={hashscanTransaction(c.transactionId)}>
                  {toDisplayTxId(c.transactionId)}
                </ExtLink>
              </details>
            </li>
          ))}
        </ul>
      )}
    </Step>
  )
}

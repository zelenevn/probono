import { queryOptions, useMutation, useQueries, useQuery } from '@tanstack/react-query'
import { useId, useState } from 'react'
import type { ProviderDirectory, ProviderRecords } from '../../integrations/ens'
import { env } from '../../integrations/env'
import type { PlatformConfig } from '../../integrations/platform'
import { BusyButton } from '../../shared/ui/BusyButton'
import { Field } from '../applications/Field'
import { providerFixtures } from '../providers/fixtures'
import { providersQuery } from '../providers/queries'
import { fetchQuote, type OpenedGrant, openGrant } from './api'
import { Problem } from './parts'
import {
  budgetOf,
  checkDraft,
  type DraftErrors,
  formatUsdc,
  type GrantDraft,
  lineCost,
  listedModels,
  MAX_PLAN_LINES,
  MAX_TITLE,
  toEpochSeconds,
  utf8Bytes,
} from './plan'
import { useRunnerSession } from './session'
import s from './Workspace.module.css'

// Step 2 and 3: the new grant form and POST /grants. Prices come from the web runner's
// POST /quotes per plan line; the budget is their sum and is never typed.

// The directory is read live from ENS; with sample data the sample directory matches the
// sample quotes, so the form works offline.
const directoryQuery = env.mocks
  ? queryOptions({
      queryKey: ['workspace', 'providers-sample'],
      queryFn: async (): Promise<ProviderDirectory> => providerFixtures,
    })
  : providersQuery

type Line = { provider: string; model: string; calls: string }

const DAY = 86_400_000
/** A `datetime-local` value for now + offset, in the person's time zone. */
const localInput = (offsetMs: number) => {
  const d = new Date(Date.now() + offsetMs)
  d.setSeconds(0, 0)
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

export function NewGrantForm({
  config,
  labName,
  onOpened,
  onCancel,
}: {
  config: PlatformConfig
  labName: string
  onOpened: (grant: OpenedGrant, draft: GrantDraft) => void
  onCancel?: () => void
}) {
  const id = useId()
  const { withToken } = useRunnerSession()
  const directory = useQuery(directoryQuery)
  const providers = (directory.data?.providers ?? []).filter(
    (p): p is ProviderRecords => p.resolved && p.status === 'active',
  )

  const [title, setTitle] = useState('')
  const [spec, setSpec] = useState('')
  const [lines, setLines] = useState<Line[]>([{ provider: '', model: '', calls: '10' }])
  const [fundBy, setFundBy] = useState(() => localInput(3 * DAY))
  const [spendBy, setSpendBy] = useState(() => localInput(14 * DAY))
  const [errors, setErrors] = useState<DraftErrors>({})

  const quotes = useQueries({
    queries: lines.map((l) => ({
      queryKey: ['workspace', 'quote', l.provider, l.model],
      queryFn: () =>
        withToken((token) =>
          fetchQuote(config, token, { providerName: l.provider, model: l.model }),
        ),
      enabled: Boolean(l.provider && l.model),
      staleTime: 60_000,
      retry: 1,
    })),
  })

  const plan = lines.map((l, i) => ({
    provider: l.provider,
    model: l.model,
    calls: Number(l.calls),
    unitPrice: quotes[i]?.data?.unitPrice ?? null,
  }))
  const budget = budgetOf(plan)

  const open = useMutation({
    mutationFn: (draft: GrantDraft) =>
      withToken((token) => openGrant(config, token, labName)).then((grant) => ({ grant, draft })),
    onSuccess: ({ grant, draft }) => onOpened(grant, draft),
  })

  const update = (i: number, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (open.isPending) return
    const draft = {
      title: title.trim(),
      spec,
      plan,
      fundBy: toEpochSeconds(fundBy),
      spendBy: toEpochSeconds(spendBy),
    }
    const found = checkDraft(draft, Math.floor(Date.now() / 1000))
    setErrors(found)
    if (Object.keys(found).length > 0 || draft.fundBy === null || draft.spendBy === null) return
    open.mutate({ ...draft, fundBy: draft.fundBy, spendBy: draft.spendBy })
  }

  const specBytes = utf8Bytes(spec).length

  return (
    <form className={`pb-card ${s.form}`} onSubmit={submit} noValidate aria-label="New grant">
      <h3 className="pb-card__title">New grant</h3>
      <Field
        id={`${id}-title`}
        label="Title"
        error={errors.title}
        hint={`${title.length}/${MAX_TITLE} characters`}
      >
        <input
          id={`${id}-title`}
          className="pb-input"
          value={title}
          maxLength={MAX_TITLE}
          onChange={(e) => setTitle(e.target.value)}
        />
      </Field>
      <Field
        id={`${id}-spec`}
        label="Specification"
        error={errors.spec}
        hint={`What the compute is for, in Markdown. It is published for donors to read. ${specBytes.toLocaleString('en-US')} bytes of 1 MB.`}
      >
        <textarea
          id={`${id}-spec`}
          className="pb-input"
          rows={8}
          value={spec}
          onChange={(e) => setSpec(e.target.value)}
        />
      </Field>

      <fieldset className={s.plan}>
        <legend className="pb-label">Plan</legend>
        {directory.isPending && <p className="pb-hint">Loading the provider directory…</p>}
        {directory.isError && (
          <Problem error={directory.error} onRetry={() => void directory.refetch()} />
        )}
        {directory.isSuccess && providers.length === 0 && (
          <p className="pb-hint">No active provider is listed in the directory right now.</p>
        )}
        {lines.map((line, i) => {
          const provider = providers.find((p) => p.name === line.provider)
          const models = listedModels(provider?.models)
          const q = quotes[i]
          const cost = lineCost(plan[i] ?? { calls: 0, unitPrice: null })
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity beyond their place
            <div key={i} className={s.planLine}>
              <label className={s.inline}>
                <span className="pb-label">Provider {i + 1}</span>
                <select
                  className="pb-input"
                  value={line.provider}
                  onChange={(e) => update(i, { provider: e.target.value, model: '' })}
                >
                  <option value="">Choose…</option>
                  {providers.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className={s.inline}>
                <label className="pb-label" htmlFor={`${id}-model-${i}`}>
                  Model {i + 1}
                </label>
                {models.length > 0 ? (
                  <select
                    id={`${id}-model-${i}`}
                    className="pb-input"
                    value={line.model}
                    onChange={(e) => update(i, { model: e.target.value })}
                  >
                    <option value="">Choose…</option>
                    {models.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={`${id}-model-${i}`}
                    className="pb-input"
                    value={line.model}
                    placeholder="Model ID"
                    onChange={(e) => update(i, { model: e.target.value.trim() })}
                  />
                )}
              </div>
              <label className={s.inline}>
                <span className="pb-label">Calls {i + 1}</span>
                <input
                  className="pb-input"
                  inputMode="numeric"
                  value={line.calls}
                  onChange={(e) => update(i, { calls: e.target.value.replace(/\D/g, '') })}
                />
              </label>
              <p className={s.price} aria-live="polite">
                {!line.provider || !line.model
                  ? 'Price after you choose'
                  : q?.isPending
                    ? 'Asking the price…'
                    : q?.data
                      ? `${formatUsdc(q.data.unitPrice)} USDC per call${cost !== null ? ` · ${formatUsdc(cost)} USDC` : ''}`
                      : null}
              </p>
              {q?.isError && <Problem error={q.error} onRetry={() => void q.refetch()} />}
              {lines.length > 1 && (
                <button
                  type="button"
                  className="pb-btn pb-btn--ghost pb-btn--sm"
                  onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
                >
                  Remove line {i + 1}
                </button>
              )}
            </div>
          )
        })}
        {lines.length < MAX_PLAN_LINES && (
          <button
            type="button"
            className="pb-btn pb-btn--secondary pb-btn--sm"
            onClick={() => setLines((ls) => [...ls, { provider: '', model: '', calls: '10' }])}
          >
            Add a plan line
          </button>
        )}
        {errors.plan && <p className="pb-error">{errors.plan}</p>}
        <p className={s.budget} data-testid="budget">
          Budget: <strong>{budget === null ? '—' : `${formatUsdc(budget)} USDC`}</strong>
          <span className="pb-hint">
            {' '}
            Calls × price per call, added up. The grant starts once donors fund all of it.
          </span>
        </p>
      </fieldset>

      <div className={s.dates}>
        <Field
          id={`${id}-fund`}
          label="Funding closes"
          error={errors.fundBy}
          hint="If the budget is not raised by then, every contribution goes back to its donor."
        >
          <input
            id={`${id}-fund`}
            className="pb-input"
            type="datetime-local"
            value={fundBy}
            onChange={(e) => setFundBy(e.target.value)}
          />
        </Field>
        <Field
          id={`${id}-spend`}
          label="Spending ends"
          error={errors.spendBy}
          hint="Calls stop being paid after this; the rest goes back to donors."
        >
          <input
            id={`${id}-spend`}
            className="pb-input"
            type="datetime-local"
            value={spendBy}
            onChange={(e) => setSpendBy(e.target.value)}
          />
        </Field>
      </div>

      <Problem error={open.error} />
      <p className={s.actions}>
        <BusyButton
          type="submit"
          className="pb-btn pb-btn--primary"
          busy={open.isPending}
          busyLabel="Opening the grant…"
        >
          Open the grant
        </BusyButton>
        {onCancel && (
          <button type="button" className="pb-btn pb-btn--ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
      </p>
      <p className="pb-hint">
        Opening creates the grant account and a key Probono keeps to pay for its calls. Your wallet
        signs nothing yet, and no money moves.
      </p>
    </form>
  )
}

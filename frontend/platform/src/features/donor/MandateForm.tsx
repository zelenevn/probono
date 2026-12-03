import { useId, useMemo, useState } from 'react'
import { useCopy } from '../../shared/ui/useCopy'
import type { Mandate } from './api'
import s from './DonorPage.module.css'
import {
  type DraftField,
  draftFromMandate,
  fieldLabel,
  type MandateDraft,
  mandateJson,
  RESEARCH_FIELDS,
  validateDraft,
} from './mandate'

const Tick = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M3.5 8.3l3 3 6-6.3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

type TextField = Exclude<DraftField, 'researchFields' | 'onlyForVerifiedGrants'>

const LIMITS: { field: TextField; label: string; affix: string; numeric: 'decimal' | 'numeric' }[] =
  [
    { field: 'maxSwapHbar', label: 'Largest single swap', affix: 'HBAR', numeric: 'decimal' },
    { field: 'maxDailyHbar', label: 'Swaps per day', affix: 'HBAR', numeric: 'decimal' },
    { field: 'minReserveHbar', label: 'Keep in reserve', affix: 'HBAR', numeric: 'decimal' },
    { field: 'maxSlippageBps', label: 'Slippage limit', affix: 'bps', numeric: 'numeric' },
    {
      field: 'maxDeviationBps',
      label: 'Deviation from reference price',
      affix: 'bps',
      numeric: 'numeric',
    },
    { field: 'maxQuoteAgeSec', label: 'Oldest quote', affix: 'sec', numeric: 'numeric' },
  ]

const sameDraft = (a: MandateDraft, b: MandateDraft) => JSON.stringify(a) === JSON.stringify(b)

/**
 * The donor's mandate as an editable draft. Until the donor types, the draft follows the
 * latest saved mandate, so a refresh never leaves stale limits to copy. Once they edit, the
 * draft is theirs; if the saved mandate changes meanwhile, they can reset to it.
 */
export function MandateForm({ donor, mandate }: { donor: string; mandate: Mandate }) {
  const current = useMemo(() => draftFromMandate(mandate), [mandate])
  // `from` is the saved mandate the edits started from.
  const [edit, setEdit] = useState<{ draft: MandateDraft; from: MandateDraft } | null>(null)
  const draft = edit?.draft ?? current
  const savedChanged = edit !== null && !sameDraft(edit.from, current)
  const { state: copyState, copy, reset: resetCopy } = useCopy({ resetAfterMs: null })
  const errors = useMemo(() => validateDraft(draft), [draft])
  const valid = Object.keys(errors).length === 0
  const json = useMemo(() => mandateJson(donor, draft), [donor, draft])
  const uid = useId()
  const id = (f: string) => `${uid}-${f}`

  const fieldOptions = [
    ...new Set([
      ...Object.keys(RESEARCH_FIELDS),
      ...current.researchFields,
      ...draft.researchFields,
    ]),
  ]

  const set = <K extends DraftField>(field: K, value: MandateDraft[K]) => {
    setEdit((e) => ({
      draft: { ...(e?.draft ?? current), [field]: value },
      from: e?.from ?? current,
    }))
    resetCopy()
  }

  const resetToCurrent = () => {
    setEdit(null)
    resetCopy()
  }

  const toggleField = (f: string, on: boolean) =>
    set(
      'researchFields',
      on ? [...draft.researchFields, f] : draft.researchFields.filter((x) => x !== f),
    )

  const input = (field: TextField, label: string, affix: string, mode: 'decimal' | 'numeric') => {
    const err = errors[field]
    return (
      <div className="pb-field" key={field}>
        <label className="pb-label" htmlFor={id(field)}>
          {label}
        </label>
        <div className="pb-input-group">
          <input
            className="pb-input pb-numeric"
            id={id(field)}
            name={field}
            inputMode={mode}
            autoComplete="off"
            value={draft[field]}
            aria-invalid={err ? true : undefined}
            aria-describedby={err ? id(`${field}-error`) : undefined}
            onChange={(e) => set(field, e.target.value)}
          />
          <span className="pb-input-affix">{affix}</span>
        </div>
        {err && (
          <p className="pb-error" id={id(`${field}-error`)}>
            {err}
          </p>
        )}
      </div>
    )
  }

  return (
    <section className={`pb-card pb-card--boxed ${s.mandate}`} aria-labelledby={id('title')}>
      <div className={s.stackTight}>
        <h2 id={id('title')} className="pb-card__title">
          Your mandate
        </h2>
        <p className={s.intro}>
          Your agent only funds requests inside these limits. Change them any time and copy the new
          mandate into the plugin.
        </p>
      </div>

      {savedChanged && (
        <div className={`pb-notice ${s.changed}`} role="status">
          <p>The saved mandate changed since you started editing.</p>
          <button
            type="button"
            className="pb-btn pb-btn--secondary pb-btn--sm"
            onClick={resetToCurrent}
          >
            Reset to current
          </button>
        </div>
      )}

      <fieldset
        className={`pb-choices ${s.fieldset}`}
        aria-describedby={errors.researchFields ? id('fields-error') : undefined}
      >
        <legend className={`pb-label ${s.legend}`}>Research fields</legend>
        <div className={s.choiceRow}>
          {fieldOptions.map((f) => (
            <label className="pb-choice" key={f}>
              <input
                type="checkbox"
                checked={draft.researchFields.includes(f)}
                onChange={(e) => toggleField(f, e.target.checked)}
              />
              <Tick />
              {fieldLabel(f)}
            </label>
          ))}
        </div>
        {errors.researchFields && (
          <p className="pb-error" id={id('fields-error')}>
            {errors.researchFields}
          </p>
        )}
      </fieldset>

      <div className={s.stackTight}>
        <div className={s.fieldGrid}>
          {input('capPerGrant', 'Cap per grant', 'USDC', 'decimal')}
          {input('totalBudget', 'Total budget', 'USDC', 'decimal')}
        </div>
        <p className="pb-hint">
          Your agent never gives more than the cap to one grant, or more than the budget in total.
        </p>
      </div>

      <fieldset className={s.fieldset}>
        <legend className={`pb-label ${s.legend}`}>Treasury limits for HBAR-to-USDC swaps</legend>
        <div className={s.fieldGrid}>
          {LIMITS.map((l) => input(l.field, l.label, l.affix, l.numeric))}
        </div>
        <label className={`pb-choice ${s.verified}`}>
          <input
            type="checkbox"
            checked={draft.onlyForVerifiedGrants}
            onChange={(e) => set('onlyForVerifiedGrants', e.target.checked)}
          />
          <Tick />
          Swap only for grants that passed all five checks
        </label>
        <p className="pb-hint">
          100 basis points are 1%. Your agent refuses any swap that breaks one of these limits and
          records which rule stopped it.
        </p>
      </fieldset>

      <details className={s.preview}>
        <summary>Show the mandate as JSON</summary>
        <pre className={s.json}>{json}</pre>
      </details>

      <div className={s.actions}>
        <button
          type="button"
          className="pb-btn pb-btn--primary"
          onClick={() => copy(json)}
          disabled={!valid}
          aria-describedby={id('copy-note')}
        >
          Copy mandate for the plugin
        </button>
        <span className={s.muted} id={id('copy-note')} role="status">
          {!valid
            ? 'Fix the fields marked above to copy the mandate.'
            : copyState === 'copied'
              ? 'Copied. Paste it into the agent plugin.'
              : copyState === 'failed'
                ? 'Copy was blocked. Open the JSON above and copy it by hand.'
                : 'Nothing is sent from this page. Probono never holds your keys.'}
        </span>
      </div>
    </section>
  )
}

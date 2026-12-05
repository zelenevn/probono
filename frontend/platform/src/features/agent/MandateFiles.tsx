import { useId, useMemo, useState } from 'react'
import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'
import {
  DEFAULT_DRAFT,
  type DraftField,
  type FilesDraft,
  fileText,
  mandateFile,
  treasuryPolicyFile,
  validateFiles,
} from './mandateFileSet'
import { MANDATE_FILE, TREASURY_POLICY_FILE } from './pluginSettings'

type TextField = Exclude<DraftField, 'verifiedGrantsOnly'>
type Input = { field: TextField; label: string; affix: string; mode: 'decimal' | 'numeric' }

const MANDATE_INPUTS: Input[] = [
  { field: 'maxPerGrantUsdc', label: 'Most for one grant', affix: 'USDC', mode: 'decimal' },
  { field: 'maxSharePercent', label: 'Most of one grant’s budget', affix: '%', mode: 'numeric' },
  { field: 'totalBudgetUsdc', label: 'Total budget', affix: 'USDC', mode: 'decimal' },
]

const POLICY_INPUTS: Input[] = [
  { field: 'maxSwapHbar', label: 'Largest single swap', affix: 'HBAR', mode: 'decimal' },
  { field: 'maxDailyHbar', label: 'Swaps per day', affix: 'HBAR', mode: 'decimal' },
  { field: 'minReserveHbar', label: 'Keep in reserve', affix: 'HBAR', mode: 'decimal' },
  { field: 'maxSlippageBps', label: 'Slippage limit', affix: 'bps', mode: 'numeric' },
  {
    field: 'maxDeviationBps',
    label: 'Deviation from Hedera’s rate',
    affix: 'bps',
    mode: 'numeric',
  },
  { field: 'maxQuoteAgeSeconds', label: 'Oldest quote', affix: 'sec', mode: 'numeric' },
]

/**
 * The donor agent's mandate and treasury policy: a form that gives exactly two files, each
 * with Copy and Download. Nothing is sent from this page.
 */
export function MandateFiles() {
  const [draft, setDraft] = useState<FilesDraft>(DEFAULT_DRAFT)
  const uid = useId()
  const id = (f: string) => `${uid}-${f}`
  const errors = useMemo(() => validateFiles(draft), [draft])
  const valid = Object.keys(errors).length === 0
  const set = <K extends DraftField>(field: K, value: FilesDraft[K]) =>
    setDraft((d) => ({ ...d, [field]: value }))

  const input = ({ field, label, affix, mode }: Input) => {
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
    <section className={`pb-card pb-card--boxed ${s.files}`} aria-labelledby={id('title')}>
      <h3 id={id('title')} className="pb-card__title">
        Your agent’s limits
      </h3>
      <p className={s.small}>
        The donor agent reads two files. Its tools refuse any gift or swap outside them, and refuse
        a file with a field they do not know.
      </p>

      <fieldset className={s.fieldset}>
        <legend className="pb-label">Mandate: how much the agent may give</legend>
        <div className={s.fieldGrid}>{MANDATE_INPUTS.map(input)}</div>
        <p className="pb-hint">
          A gift to one grant stays under both the amount and the share of that grant’s budget.
        </p>
      </fieldset>

      <fieldset className={s.fieldset}>
        <legend className="pb-label">Treasury policy: HBAR-to-USDC swaps</legend>
        <div className={s.fieldGrid}>{POLICY_INPUTS.map(input)}</div>
        <label className="pb-choice">
          <input
            type="checkbox"
            checked={draft.verifiedGrantsOnly}
            onChange={(e) => set('verifiedGrantsOnly', e.target.checked)}
          />
          Swap only for grants that passed every check
        </label>
        <p className="pb-hint">100 basis points are 1%.</p>
      </fieldset>

      <p className={s.small}>
        Research fields are not part of these files: the agent does not filter by field. Tell it
        your interests in the task you give it instead.
      </p>

      {!valid && (
        <p className="pb-error" role="status">
          Fix the fields marked above to get the files.
        </p>
      )}
      <CodeBlock
        title={MANDATE_FILE}
        filename={MANDATE_FILE}
        text={valid ? fileText(mandateFile(draft)) : '{}\n'}
        disabled={!valid}
      />
      <CodeBlock
        title={TREASURY_POLICY_FILE}
        filename={TREASURY_POLICY_FILE}
        text={valid ? fileText(treasuryPolicyFile(draft)) : '{}\n'}
        disabled={!valid}
      />
    </section>
  )
}

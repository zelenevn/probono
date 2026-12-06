import { useId, useMemo, useState } from 'react'
import { CopyIcon, DoneIcon } from '../../shared/ui/icons'
import { useCopy } from '../../shared/ui/useCopy'
import a from '../applications/Apply.module.css'
import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'
import l from './Limits.module.css'
import {
  BUDGET_MAX,
  BUDGET_MIN,
  type PluginInstall,
  perGrantFor,
  type Shell,
  SLIDER_STEPS,
  SPREADS,
  type Spread,
  setupCommand,
  sliderToUsdc,
  spreadOf,
  usdcToSlider,
} from './limits'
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
]

const POLICY_INPUTS: Input[] = [
  { field: 'maxSwapHbar', label: 'Largest single swap', affix: 'HBAR', mode: 'decimal' },
  { field: 'maxDailyHbar', label: 'Most swapped in 24 hours', affix: 'HBAR', mode: 'decimal' },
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

const SHELLS: { value: Shell; label: string }[] = [
  { value: 'posix', label: 'macOS or Linux' },
  { value: 'powershell', label: 'Windows PowerShell' },
]

const START_SPREAD: Spread = 'ten'
const START_DRAFT: FilesDraft = {
  ...DEFAULT_DRAFT,
  maxPerGrantUsdc: perGrantFor(DEFAULT_DRAFT.totalBudgetUsdc, START_SPREAD) ?? '0.10',
}

/**
 * The donor agent's mandate and treasury policy in two decisions: a total budget and how widely
 * to spread it. Every value stays editable. The result is one command that writes both files;
 * the JSON is there to read but folded away. Nothing is sent from this page.
 */
export function MandateFiles({ install }: { install?: PluginInstall } = {}) {
  const [draft, setDraft] = useState<FilesDraft>(START_DRAFT)
  const [spread, setSpread] = useState<Spread | null>(START_SPREAD)
  const [shell, setShell] = useState<Shell>(() =>
    typeof navigator !== 'undefined' && /Win/i.test(navigator.userAgent) ? 'powershell' : 'posix',
  )
  const uid = useId()
  const id = (f: string) => `${uid}-${f}`
  const errors = useMemo(() => validateFiles(draft), [draft])
  const valid = Object.keys(errors).length === 0
  const command = valid ? setupCommand(draft, shell, install) : '\n'
  const { state: copyState, copy } = useCopy()

  const setTotal = (total: string) =>
    setDraft((d) => {
      const perGrant = spread ? perGrantFor(total, spread) : null
      return { ...d, totalBudgetUsdc: total, ...(perGrant ? { maxPerGrantUsdc: perGrant } : {}) }
    })

  const pickSpread = (next: Spread) => {
    setSpread(next)
    setDraft((d) => {
      const perGrant = perGrantFor(d.totalBudgetUsdc, next)
      return perGrant ? { ...d, maxPerGrantUsdc: perGrant } : d
    })
  }

  const set = <K extends DraftField>(field: K, value: FilesDraft[K]) => {
    if (field === 'totalBudgetUsdc') return setTotal(value as string)
    const next = { ...draft, [field]: value }
    setDraft(next)
    if (field === 'maxPerGrantUsdc') setSpread(spreadOf(next))
  }

  const errorText = (field: DraftField) =>
    errors[field] && (
      <p className="pb-error" id={id(`${field}-error`)}>
        {errors[field]}
      </p>
    )

  const input = ({ field, label, affix, mode }: Input) => (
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
          aria-invalid={errors[field] ? true : undefined}
          aria-describedby={errors[field] ? id(`${field}-error`) : undefined}
          onChange={(e) => set(field, e.target.value)}
        />
        <span className="pb-input-affix">{affix}</span>
      </div>
      {errorText(field)}
    </div>
  )

  const shareText = `${draft.maxSharePercent.trim()}%`

  return (
    <section className={`pb-card pb-card--boxed ${s.files}`} aria-labelledby={id('title')}>
      <h3 id={id('title')} className="pb-card__title">
        Your agent’s limits
      </h3>
      <p className={s.small}>
        The agent’s tools refuse any gift or swap outside these limits. The setup command also lets
        one session give up to the total budget and swap up to the 24-hour HBAR limit.
      </p>

      <div className={l.budget}>
        <label className="pb-label" htmlFor={id('totalBudgetUsdc')}>
          Total budget
        </label>
        <div className={l.budgetRow}>
          <div className={l.slider}>
            <input
              type="range"
              className={l.range}
              min={0}
              max={SLIDER_STEPS}
              value={usdcToSlider(draft.totalBudgetUsdc)}
              aria-label="Total budget slider"
              aria-valuetext={`${draft.totalBudgetUsdc} USDC`}
              onChange={(e) => setTotal(sliderToUsdc(Number(e.target.value)))}
            />
            <div className={l.scale} aria-hidden="true">
              <span>{BUDGET_MIN}</span>
              <span>1</span>
              <span>{BUDGET_MAX.toLocaleString('en')}</span>
            </div>
          </div>
          <div className="pb-input-group">
            <input
              className="pb-input pb-numeric"
              id={id('totalBudgetUsdc')}
              name="totalBudgetUsdc"
              inputMode="decimal"
              autoComplete="off"
              value={draft.totalBudgetUsdc}
              aria-invalid={errors.totalBudgetUsdc ? true : undefined}
              aria-describedby={
                errors.totalBudgetUsdc ? id('totalBudgetUsdc-error') : id('budget-hint')
              }
              onChange={(e) => setTotal(e.target.value)}
            />
            <span className="pb-input-affix">USDC</span>
          </div>
        </div>
        {errorText('totalBudgetUsdc')}
        <p className="pb-hint" id={id('budget-hint')}>
          The most it gives in all. Type any amount, also above {BUDGET_MAX.toLocaleString('en')}.
        </p>
      </div>

      <fieldset className={s.fieldset}>
        <legend className="pb-label">How widely to spread it</legend>
        <div className="pb-choices">
          {SPREADS.map((o) => (
            <label key={o.value} className="pb-choice">
              <input
                type="radio"
                name={id('spread')}
                value={o.value}
                checked={spread === o.value}
                onChange={() => pickSpread(o.value)}
              />
              {o.label}
            </label>
          ))}
        </div>
        {!spread && (
          <p className="pb-hint">Your own cap for one grant is set under “Edit every value”.</p>
        )}
      </fieldset>

      <dl className={l.derived} aria-label="What follows from it">
        <div>
          <dt>Most for one grant</dt>
          <dd>{draft.maxPerGrantUsdc.trim() || '—'} USDC</dd>
        </div>
        <div>
          <dt>Most of one grant’s budget</dt>
          <dd>{shareText}</dd>
        </div>
        <div>
          <dt>Largest swap</dt>
          <dd>{draft.maxSwapHbar.trim() || '—'} HBAR</dd>
        </div>
        <div>
          <dt>Keep in reserve</dt>
          <dd>{draft.minReserveHbar.trim() || '—'} HBAR</dd>
        </div>
      </dl>

      <details className={a.disclosure}>
        <summary>Edit every value</summary>
        <div className={l.every}>
          <fieldset className={s.fieldset}>
            <legend className="pb-label">How much the agent may give</legend>
            <div className={s.fieldGrid}>{MANDATE_INPUTS.map(input)}</div>
            <p className="pb-hint">
              A gift to one grant stays within both the amount and the share of that grant’s budget.
            </p>
          </fieldset>
          <fieldset className={s.fieldset}>
            <legend className="pb-label">How it swaps HBAR for USDC</legend>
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
            Research fields are not limits: the agent does not filter by field. Tell it your
            interests in the task you give it instead.
          </p>
        </div>
      </details>

      {!valid && (
        <p className="pb-error" role="status">
          Fix the values marked above to get the command.
        </p>
      )}

      <fieldset className={s.fieldset}>
        <legend className="pb-label">Your terminal</legend>
        <div className="pb-choices">
          {SHELLS.map((o) => (
            <label key={o.value} className="pb-choice">
              <input
                type="radio"
                name={id('shell')}
                value={o.value}
                checked={shell === o.value}
                onChange={() => setShell(o.value)}
              />
              {o.label}
            </label>
          ))}
        </div>
      </fieldset>
      <div className={l.copyRow}>
        <button
          type="button"
          className="pb-btn pb-btn--primary"
          disabled={!valid}
          onClick={() => copy(command)}
        >
          {copyState === 'copied' ? <DoneIcon /> : <CopyIcon />}
          {copyState === 'copied' ? 'Copied' : 'Copy the setup command'}
        </button>
        <p
          className={copyState === 'failed' ? 'pb-error' : 'pb-visually-hidden'}
          aria-live="polite"
        >
          {copyState === 'failed'
            ? 'Copy blocked: open the command below and select it instead.'
            : copyState === 'copied'
              ? 'Setup command copied'
              : ''}
        </p>
      </div>
      <p className={s.small}>
        Paste it into a terminal on the agent’s machine. It saves{' '}
        <span className="mono">{MANDATE_FILE}</span> and{' '}
        <span className="mono">{TREASURY_POLICY_FILE}</span> in{' '}
        <span className="mono">~/.probono</span>
        {install
          ? ', then installs the Probono plugin for Claude Code from GitHub with these files as its settings. It may say other options are not set: leave them empty for now. Run it again after changing the limits.'
          : ' and prints the three settings for the plugin. Run it again after a change.'}
      </p>

      <details className={a.disclosure}>
        <summary>Show the command and the files</summary>
        <div className={l.every}>
          <CodeBlock title="Setup command" text={command} disabled={!valid} />
          <CodeBlock
            title={MANDATE_FILE}
            text={valid ? fileText(mandateFile(draft)) : '{}\n'}
            disabled={!valid}
          />
          <CodeBlock
            title={TREASURY_POLICY_FILE}
            text={valid ? fileText(treasuryPolicyFile(draft)) : '{}\n'}
            disabled={!valid}
          />
        </div>
      </details>
    </section>
  )
}

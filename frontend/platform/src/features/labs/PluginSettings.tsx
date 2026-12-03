import { useId } from 'react'
import { Link } from 'react-router'
import { CopyIcon, DoneIcon } from '../../shared/ui/icons'
import { useCopy } from '../../shared/ui/useCopy'
import type { LabApplication, PluginNetwork } from './api'
import { envText, pluginEnvLines } from './format'
import s from './Lab.module.css'

const ANNOUNCEMENT = {
  idle: '',
  copied: 'Plugin settings copied',
  failed: 'Copy blocked, select the text instead',
}

/** Copyable .env block for the Probono plugin. Non-secret values only; never a key. */
export function PluginSettings({
  application,
  network,
  indexerUrl,
}: {
  application: Pick<LabApplication, 'ensName' | 'agentAccount'>
  network: PluginNetwork
  indexerUrl: string
}) {
  const headingId = useId()
  const { state, copy } = useCopy()
  const lines = pluginEnvLines(application, network, indexerUrl)

  return (
    <section className="pb-card" aria-labelledby={headingId}>
      <div className="pb-card__header">
        <h2 id={headingId} className="pb-card__title">
          Plugin settings
        </h2>
        <button
          type="button"
          className={`pb-btn pb-btn--secondary pb-btn--sm ${s.copy}`}
          onClick={() => copy(envText(lines))}
        >
          {state === 'copied' ? <DoneIcon /> : <CopyIcon />}
          {state === 'copied' ? 'Copied' : 'Copy .env'}
        </button>
      </div>
      <p className={s.small}>
        Paste these lines into the .env file of the Probono plugin on the machine that runs your
        agent.
      </p>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code must be reachable by keyboard */}
      <pre className={s.env} tabIndex={0}>
        {lines.map((line) => (
          <span key={line.text} className={line.comment ? s.envComment : undefined}>
            {line.text}
            {'\n'}
          </span>
        ))}
      </pre>
      <p className={state === 'failed' ? 'pb-error' : 'pb-visually-hidden'} aria-live="polite">
        {ANNOUNCEMENT[state]}
      </p>
      <p className={s.small}>
        Next: write your first task and publish a grant from the plugin. Your usage appears on{' '}
        <Link to={`/labs/${application.ensName}`}>your public lab page</Link>.
      </p>
    </section>
  )
}

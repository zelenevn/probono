import { useId, useState } from 'react'
import { Link } from 'react-router'
import { CopyIcon, DoneIcon } from '../../shared/ui/icons'
import type { LabApplication, PluginNetwork } from './api'
import { envText, pluginEnvLines } from './format'
import s from './Lab.module.css'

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
  const [copied, setCopied] = useState(false)
  const lines = pluginEnvLines(application, network, indexerUrl)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(envText(lines))
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard can be blocked; the block stays selectable.
    }
  }

  return (
    <section className="pb-card" aria-labelledby={headingId}>
      <div className="pb-card__header">
        <h2 id={headingId} className={s.h2}>
          Plugin settings
        </h2>
        <button
          type="button"
          className={`pb-btn pb-btn--secondary pb-btn--sm ${s.copy}`}
          onClick={copy}
        >
          {copied ? <DoneIcon /> : <CopyIcon />}
          {copied ? 'Copied' : 'Copy .env'}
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
      <span className="pb-visually-hidden" role="status">
        {copied ? 'Plugin settings copied' : ''}
      </span>
      <p className={s.small}>
        Next: write your first task and publish a grant from the plugin. Your usage appears on{' '}
        <Link to={`/labs/${application.ensName}`}>your public lab page</Link>.
      </p>
    </section>
  )
}

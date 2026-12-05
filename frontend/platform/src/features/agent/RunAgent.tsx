import { useId, useState } from 'react'
import { platformApiConfigured, usePlatformConfig } from '../../integrations/platform'
import { QueryState } from '../../shared/QueryState'
import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'
import { MandateFiles } from './MandateFiles'
import {
  type AgentRole,
  MANDATE_FILE,
  pluginSettings,
  settingsText,
  TREASURY_POLICY_FILE,
} from './pluginSettings'

const EXAMPLE_TASK: Record<AgentRole, string> = {
  lab: 'Summarise these three abstracts on PKD1 variant effects through Probono: price one call per abstract and one synthesis call with the cheapest listed provider, open a grant with that plan, publish the request, wait for funding, make the paid calls, then post the report as the result.',
  donor:
    'Fund this round: list the open requests, verify each one, and fund those that pass every check and fit my mandate, swapping HBAR for USDC within my treasury policy if needed. I care most about genomics and rare disease. Report what you gave, swapped and declined, and why.',
}

const joinPath = (folder: string, file: string) =>
  folder ? `${folder.replace(/[/\\]+$/, '')}/${file}` : `/path/to/${file}`

/** "Run an agent": the plugin settings for this name, the donor's files and the first run. */
export function RunAgent({
  role,
  accountId,
  ensName,
}: {
  role: AgentRole
  accountId: string
  ensName: string
}) {
  const headingId = useId()
  const folderId = useId()
  const [folder, setFolder] = useState('')
  const config = usePlatformConfig()

  return (
    <section className={`pb-card ${s.path}`} aria-labelledby={headingId}>
      <h2 id={headingId} className="pb-card__title">
        Run an agent
      </h2>
      <p className={s.small}>
        A Claude Code agent with the Probono plugin works for {ensName} on your machine. It holds
        the agent account’s key there and signs everything itself.{' '}
        <strong>
          You enter the private key yourself in <span className="mono">/plugin configure</span>; the
          platform never sees it.
        </strong>
      </p>

      {role === 'donor' && (
        <>
          <MandateFiles />
          <div className="pb-field">
            <label className="pb-label" htmlFor={folderId}>
              Folder with the two files on the agent’s machine
            </label>
            <input
              id={folderId}
              className="pb-input pb-input--mono"
              placeholder="/home/you/probono"
              spellCheck={false}
              autoCapitalize="none"
              value={folder}
              onChange={(e) => setFolder(e.target.value.trim())}
              aria-describedby={`${folderId}-hint`}
            />
            <p className="pb-hint" id={`${folderId}-hint`}>
              Save both files there. The settings <span className="mono">donor_mandate</span> and{' '}
              <span className="mono">treasury_policy</span> take their absolute paths.
            </p>
          </div>
        </>
      )}

      {!platformApiConfigured() ? (
        <p className="pb-notice" role="status">
          The platform API is not configured here, so the plugin settings cannot be shown.
        </p>
      ) : (
        <QueryState query={config}>
          {(cfg) => {
            const block = pluginSettings({
              role,
              accountId,
              ensName,
              config: cfg,
              files:
                role === 'donor'
                  ? {
                      mandate: joinPath(folder, MANDATE_FILE),
                      treasuryPolicy: joinPath(folder, TREASURY_POLICY_FILE),
                    }
                  : undefined,
            })
            const ready = block.blockers.length === 0
            return (
              <>
                {!ready && (
                  <div className={`pb-notice ${s.noticeStack}`} role="alert">
                    {block.blockers.map((b) => (
                      <p key={b}>{b}</p>
                    ))}
                    <p>The settings below are not ready to use until this is fixed.</p>
                    <button
                      type="button"
                      className="pb-btn pb-btn--secondary pb-btn--sm"
                      onClick={() => config.refetch()}
                    >
                      Check again
                    </button>
                  </div>
                )}
                <CodeBlock
                  title="Plugin settings"
                  text={settingsText(block)}
                  copyLabel="Copy"
                  disabled={!ready}
                />
                <p className={s.small}>
                  Run the two commands in Claude Code. It asks for each setting when the plugin is
                  installed; <span className="mono">/plugin configure probono@probono</span> changes
                  them later. Leave <span className="mono">request_topic</span> and{' '}
                  <span className="mono">receipt_topic</span> empty for the shared Probono topics,
                  and type <span className="mono">private_key</span> yourself.
                </p>
                {block.notes.map((n) => (
                  <p key={n} className="pb-notice">
                    {n}
                  </p>
                ))}
              </>
            )
          }}
        </QueryState>
      )}

      <h3 className={s.subTitle}>First run</h3>
      <CodeBlock title="Start the agent" text={`claude --agent probono:${role}\n`} />
      <p className={s.small}>Then give it a task in one paragraph, for example:</p>
      <blockquote className={s.quote}>{EXAMPLE_TASK[role]}</blockquote>
    </section>
  )
}

import { platformApiConfigured, usePlatformConfig } from '../../integrations/platform'
import { QueryState } from '../../shared/QueryState'
import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'
import { MandateFiles } from './MandateFiles'
import { PluginCommands } from './PluginCommands'
import { type AgentRole, pluginSettings } from './pluginSettings'

const EXAMPLE_TASK: Record<AgentRole, string> = {
  lab: 'Summarise these three abstracts on PKD1 variant effects through Probono: price one call per abstract and one synthesis call with the cheapest listed provider, open a grant with that plan, publish the request, wait for funding, make the paid calls, then post the report as the result.',
  donor:
    'Fund this round: list the open requests, verify each one, and fund those that pass every check and fit my mandate, swapping HBAR for USDC within my treasury policy if needed. I care most about genomics and rare disease. Report what you gave, swapped and declined, and why.',
}

/** "With an agent": numbered steps from installing the plugin to the first task. */
export function RunAgent({
  role,
  accountId,
  ensName,
  paired = false,
}: {
  role: AgentRole
  accountId: string
  ensName: string
  /** Connected by pairing (/connect): the plugin reads everything but `role` from its connection file. */
  paired?: boolean
}) {
  const config = usePlatformConfig()

  const donorFiles = role === 'donor' && (
    <li>
      <h3 className={s.stepName}>Set your limits</h3>
      <MandateFiles />
    </li>
  )

  const lastSteps = (
    <>
      <li>
        <h3 className={s.stepName}>Start the agent</h3>
        <CodeBlock title="Terminal" text={`claude --agent probono:${role}\n`} />
      </li>
      <li>
        <h3 className={s.stepName}>Give it a task</h3>
        <p className={s.small}>One paragraph is enough, for example:</p>
        <blockquote className={s.quote}>{EXAMPLE_TASK[role]}</blockquote>
      </li>
    </>
  )

  return (
    <div className={s.panel}>
      <p className={s.small}>
        The agent works for <span className="mono">{ensName}</span> and signs with the agent
        account’s key, which stays on your machine.{' '}
        <strong>
          {paired
            ? 'The platform never sees the key: the agent made it itself.'
            : 'The platform never sees the key: you type it yourself.'}
        </strong>
      </p>

      {!platformApiConfigured() ? (
        <>
          <p className="pb-notice" role="status">
            The plugin settings cannot be shown on this deployment.
          </p>
          <ol className={s.steps}>{lastSteps}</ol>
        </>
      ) : (
        <QueryState query={config}>
          {(cfg) => {
            const block = pluginSettings({ role, accountId, ensName, config: cfg, paired })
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
                <ol className={s.steps}>
                  <li>
                    <h3 className={s.stepName}>Install the Probono plugin</h3>
                    <PluginCommands commands={block.commands} disabled={!ready} />
                  </li>
                  {donorFiles}
                  <li>
                    <h3 className={s.stepName}>Enter the settings</h3>
                    {paired ? (
                      <p className={s.small}>
                        Your agent was connected by pairing: it reads its account, key, name and the
                        signer from its connection file, so only <span className="mono">role</span>
                        {role === 'donor' ? ' and the two file paths are' : ' is'} needed. Leave
                        everything else empty. To change them later:{' '}
                        <span className="mono">/plugin configure probono@probono</span>.
                      </p>
                    ) : (
                      <p className={s.small}>
                        Claude Code asks for each one while installing. Leave{' '}
                        <span className="mono">request_topic</span> and{' '}
                        <span className="mono">receipt_topic</span> empty for the shared topics, and
                        type <span className="mono">private_key</span> yourself. To change them
                        later: <span className="mono">/plugin configure probono@probono</span>.
                      </p>
                    )}
                    <CodeBlock
                      title="Settings"
                      text={`${block.settings.map(([k, v]) => `${k}=${v}`).join('\n')}\n`}
                      disabled={!ready}
                    />
                    {role === 'donor' && (
                      <p className={s.small}>
                        For <span className="mono">donor_mandate</span> and{' '}
                        <span className="mono">treasury_policy</span>, use the full paths the setup
                        command printed. If your wallet created the agent’s account on the connect
                        page, the agent already has its account and key: set only{' '}
                        <span className="mono">ens_name</span>.
                      </p>
                    )}
                    {block.notes.map((n) => (
                      <p key={n} className="pb-notice">
                        {n}
                      </p>
                    ))}
                  </li>
                  {lastSteps}
                </ol>
              </>
            )
          }}
        </QueryState>
      )}
    </div>
  )
}

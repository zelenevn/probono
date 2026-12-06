import { Link } from 'react-router'
import { platformApiConfigured, usePlatformConfig } from '../../integrations/platform'
import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'
import { MandateFiles } from './MandateFiles'

const TASK =
  'Fund this round: list the open requests, verify each one, and fund those that pass every check and fit my mandate, swapping HBAR for USDC within my treasury policy if needed. I care most about genomics and rare disease. Report what you gave, swapped and declined, and why.'

/**
 * /agents: start a donor agent. The agent leads: it makes its own key and prints a link, and the
 * wallet signs once on /connect to create its account. Only the limits are set by hand.
 */
export function StartDonorAgent() {
  const config = usePlatformConfig()
  const plugin = platformApiConfigured() ? config.data?.plugin : undefined
  const marketplace = plugin?.marketplace ?? 'zelenevn/probono'
  const name = plugin?.name ?? 'probono'

  return (
    <ol className={s.steps}>
      <li>
        <h3 className={s.stepName}>Set your limits and install the plugin</h3>
        <p className={s.small}>
          Pick a budget and how widely to spread it, then paste one command into a terminal.
        </p>
        <div className="pb-notice">
          <p>
            A donor agent runs in Claude Code in a terminal (the{' '}
            <span className="mono">claude</span> command). Claude Desktop does not run the commands
            below: its <span className="mono">/plugin</span> opens the plugin screen instead.
          </p>
        </div>
        <MandateFiles install={{ marketplace, name }} />
      </li>
      <li>
        <h3 className={s.stepName}>Start the agent and connect your wallet</h3>
        <CodeBlock title="Terminal" text={`claude --agent ${name}:donor\n`} />
        <p className={s.small}>
          The agent makes its own key and shows a link with a fingerprint. Open it, check the
          fingerprint matches, and sign one transaction: your wallet creates the agent’s account and
          funds it with HBAR. Either key can sign for it alone, so your wallet can take the money
          back or remove the agent’s key. Then tell the agent you are done.
        </p>
      </li>
      <li>
        <h3 className={s.stepName}>Give it a task</h3>
        <blockquote className={s.quote}>{TASK}</blockquote>
        <p className={s.small}>
          Before its first gift the agent needs a donor name: it asks you for one and applies, or
          you can <Link to="/donor/apply">apply for one</Link> with the agent’s account. A person
          reviews every donor name. Once it is issued, set it as{' '}
          <span className="mono">ens_name</span> in{' '}
          <span className="mono">{`/plugin configure ${name}@${name}`}</span>.
        </p>
      </li>
    </ol>
  )
}

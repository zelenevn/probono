import { Link } from 'react-router'
import { platformApiConfigured, usePlatformConfig } from '../../integrations/platform'
import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'
import { MandateFiles } from './MandateFiles'
import { PluginCommands } from './PluginCommands'
import { EXAMPLE_DIR, MANDATE_FILE, TREASURY_POLICY_FILE } from './pluginSettings'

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
        <h3 className={s.stepName}>Install the Probono plugin in Claude Code</h3>
        <PluginCommands
          commands={[`/plugin marketplace add ${marketplace}`, `/plugin install ${name}@${name}`]}
        />
      </li>
      <li>
        <h3 className={s.stepName}>Set your limits</h3>
        <p className={s.small}>
          Pick a budget, then copy one command that saves them on the agent’s machine. By default
          the agent gives at most 1 USDC in all and 0.10 USDC to one grant.
        </p>
        <MandateFiles />
      </li>
      <li>
        <h3 className={s.stepName}>Enter three settings</h3>
        <p className={s.small}>
          The setup command printed them with your full paths: paste those when Claude Code asks,
          and leave the rest empty. To change them later:{' '}
          <span className="mono">
            /plugin configure {name}@{name}
          </span>
          .
        </p>
        <CodeBlock
          title="Settings, for example"
          text={`role=donor\ndonor_mandate=${EXAMPLE_DIR}/${MANDATE_FILE}\ntreasury_policy=${EXAMPLE_DIR}/${TREASURY_POLICY_FILE}\n`}
        />
      </li>
      <li>
        <h3 className={s.stepName}>Start the agent and connect your wallet</h3>
        <CodeBlock title="Terminal" text={`claude --agent ${name}:donor\n`} />
        <p className={s.small}>
          The agent makes its own key and shows a link with a fingerprint. Open it, check the
          fingerprint matches, and sign one transaction: your wallet creates the agent’s account and
          funds it with HBAR. Its key is “the agent’s or your wallet’s”, so you can always take the
          money back or switch the agent off. Then tell the agent you are done.
        </p>
      </li>
      <li>
        <h3 className={s.stepName}>Give it a task</h3>
        <blockquote className={s.quote}>{TASK}</blockquote>
        <p className={s.small}>
          To have its gifts show under a name, <Link to="/donor/apply">claim a donor name</Link> for
          the agent’s account. A person reviews every donor name.
        </p>
      </li>
    </ol>
  )
}

import { Link } from 'react-router'
import { platformApiConfigured, usePlatformConfig } from '../../integrations/platform'
import a from '../applications/Apply.module.css'
import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'
import { MandateFiles } from './MandateFiles'
import { MANDATE_FILE, TREASURY_POLICY_FILE } from './pluginSettings'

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
        <CodeBlock
          title="Claude Code"
          text={`/plugin marketplace add ${marketplace}\n/plugin install ${name}@${name}\n`}
        />
      </li>
      <li>
        <h3 className={s.stepName}>Save your limits</h3>
        <p className={s.small}>
          Two small files on the agent’s machine. The defaults let it give at most 0.05 USDC to one
          grant and 1 USDC in total, and swap at most 25 HBAR at a time. Its tools refuse anything
          outside them, whatever the agent is told.
        </p>
        <details className={a.disclosure}>
          <summary>
            Set the limits and download <span className="mono">{MANDATE_FILE}</span> and{' '}
            <span className="mono">{TREASURY_POLICY_FILE}</span>
          </summary>
          <MandateFiles />
        </details>
      </li>
      <li>
        <h3 className={s.stepName}>Enter three settings</h3>
        <p className={s.small}>
          Claude Code asks for them while installing; leave the rest empty. To change them later:{' '}
          <span className="mono">
            /plugin configure {name}@{name}
          </span>
          .
        </p>
        <CodeBlock
          title="Settings"
          text={`role=donor\ndonor_mandate=/path/to/${MANDATE_FILE}\ntreasury_policy=/path/to/${TREASURY_POLICY_FILE}\n`}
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

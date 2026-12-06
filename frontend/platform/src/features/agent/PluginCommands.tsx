import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'

const TITLES = ['First: add the Probono repository on GitHub', 'Then: install the plugin from it']

/**
 * The plugin's install commands, one block each: Claude Code runs a single /plugin command per
 * message and refuses a paste with two lines.
 */
export function PluginCommands({
  commands,
  disabled = false,
}: {
  commands: string[]
  disabled?: boolean
}) {
  return (
    <>
      <p className={s.small}>
        The plugin installs straight from our public GitHub repository, not from a store. Send the
        two commands in Claude Code one at a time: it takes one{' '}
        <span className="mono">/plugin</span> command per message. In Claude Desktop,{' '}
        <span className="mono">/plugin</span> opens the plugin screen instead: run{' '}
        <span className="mono">claude plugin marketplace add …</span> and{' '}
        <span className="mono">claude plugin install …</span> in a terminal.
      </p>
      {commands.map((command, i) => (
        <CodeBlock
          key={command}
          title={TITLES[i] ?? 'Then'}
          text={`${command}\n`}
          disabled={disabled}
        />
      ))}
    </>
  )
}

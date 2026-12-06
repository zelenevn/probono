import s from '../applications/Status.module.css'
import { CodeBlock } from './CodeBlock'

const TITLES = ['First: add the marketplace', 'Then: install the plugin']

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
        Send them in Claude Code one at a time: it takes one <span className="mono">/plugin</span>{' '}
        command per message.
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

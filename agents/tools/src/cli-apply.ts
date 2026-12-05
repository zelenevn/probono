import { parseArgs } from 'node:util'
import { type CliContext, required, UsageError } from './cli-support.ts'
import { applicationsFor, applyFor } from './operations.ts'
import { type ApplicationRole, applicationRoles } from './platform.ts'

export const applyUsage = `  probono apply        --role <lab|donor|provider> --label <label> [--agent-account <id>]
                       [--endpoint <url> --models <list>] [--field <name>=<value> ...]
  probono applications [--id <application id>]`

const options = {
  role: { type: 'string' },
  label: { type: 'string' },
  'agent-account': { type: 'string' },
  endpoint: { type: 'string' },
  models: { type: 'string' },
  field: { type: 'string', multiple: true },
  id: { type: 'string' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

export const applyCommands = new Set(['apply', 'applications'])

function roleOf(text: string | undefined): ApplicationRole {
  const role = applicationRoles.find((candidate) => candidate === text)
  if (!role) throw new UsageError(`--role must be one of ${applicationRoles.join(', ')}`)
  return role
}

function fieldsOf(values: Values): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const entry of values.field ?? []) {
    const at = entry.indexOf('=')
    if (at < 1) throw new UsageError(`--field must be <name>=<value>, got ${JSON.stringify(entry)}`)
    fields[entry.slice(0, at)] = entry.slice(at + 1)
  }
  if (values.endpoint !== undefined) fields.endpoint = values.endpoint
  if (values.models !== undefined) fields.models = values.models
  return fields
}

export function parseApplyArgs(args: string[]): Values {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`)
  if (positionals[0] === 'apply') {
    roleOf(values.role)
    required(values.label, 'label')
    fieldsOf(values)
  } else if (Object.keys(values).some((name) => name !== 'id')) {
    throw new UsageError('applications takes only --id')
  }
  return values
}

async function runApply(values: Values, context: CliContext): Promise<void> {
  const submitted = await applyFor(context, {
    role: roleOf(values.role),
    label: required(values.label, 'label'),
    ...(values['agent-account'] === undefined ? {} : { agentAccount: values['agent-account'] }),
    fields: fieldsOf(values),
  })
  const print = context.stdout
  print(`application ${submitted.id}`)
  print(`status      ${submitted.status}`)
  print(`name        ${submitted.ensName}`)
  print(`applicant   ${submitted.applicantAccount}`)
  print(`agent       ${submitted.agentAccount}`)
}

async function runApplications(values: Values, context: CliContext): Promise<void> {
  const { account, applications } = await applicationsFor(context, values.id)
  const print = context.stdout
  if (applications.length === 0) {
    print(`no applications from ${account}${values.id ? ` with ID ${values.id}` : ''}`)
    return
  }
  for (const entry of applications) {
    print(
      `${entry.id}  ${entry.status.padEnd(10)}  ${entry.role.padEnd(8)}  ${entry.ensName}  ${entry.submittedAt}`,
    )
  }
}

export async function runApplyCommand(
  command: string,
  values: Values,
  context: CliContext,
): Promise<void> {
  if (command === 'apply') return runApply(values, context)
  return runApplications(values, context)
}

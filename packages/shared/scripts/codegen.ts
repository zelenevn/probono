import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { canonicalize } from '../src/canonical.ts'
import { sha256Hex } from '../src/hash.ts'

type Schema = {
  $ref?: string
  const?: unknown
  enum?: unknown[]
  type?: string
  items?: Schema
  properties?: Record<string, Schema>
  required?: string[]
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function messageSchemaFiles(root: string): string[] {
  return readdirSync(join(root, 'schemas/messages'))
    .filter((name) => name.endsWith('.json'))
    .sort()
}

function typeName(messageType: string): string {
  return messageType
    .split(/[.-]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function literal(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : JSON.stringify(value)
}

function renderType(schema: Schema, defs: Record<string, Schema>, indent: string): string {
  if (schema.$ref) {
    const name = schema.$ref.split('/').pop() ?? ''
    const target = defs[name]
    if (!target) throw new Error(`unresolved $ref ${schema.$ref}`)
    return renderType(target, defs, indent)
  }
  if ('const' in schema) return literal(schema.const)
  if (schema.enum) return schema.enum.map(literal).join(' | ')
  switch (schema.type) {
    case 'string':
      return 'string'
    case 'integer':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'array':
      return `Array<${renderType(schema.items ?? {}, defs, indent)}>`
    case 'object':
      return renderObject(schema, defs, indent)
    default:
      throw new Error(`unsupported schema ${JSON.stringify(schema)}`)
  }
}

function renderObject(schema: Schema, defs: Record<string, Schema>, indent: string): string {
  const inner = `${indent}  `
  const required = new Set(schema.required ?? [])
  const lines = Object.entries(schema.properties ?? {}).map(([key, property]) => {
    const optional = required.has(key) ? '' : '?'
    return `${inner}${key}${optional}: ${renderType(property, defs, inner)}`
  })
  return `{\n${lines.join('\n')}\n${indent}}`
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

export function renderModule(root: string): string {
  const defsDocument = readJson<{ $defs: Record<string, Schema> }>(join(root, 'schemas/defs.json'))
  const files = messageSchemaFiles(root)
  const messages = files.map((file) => {
    const schema = readJson<Schema>(join(root, 'schemas/messages', file))
    const type = file.replace(/\.json$/, '')
    if (schema.properties?.type?.const !== type) {
      throw new Error(`schemas/messages/${file} must declare type const "${type}"`)
    }
    return { type, name: typeName(type), schema }
  })

  const parts = [
    `export const messageTypes = [\n${messages.map((m) => `  '${m.type}',`).join('\n')}\n] as const`,
    ...messages.map(
      (m) => `export type ${m.name} = ${renderType(m.schema, defsDocument.$defs, '')}`,
    ),
    `export type Message =\n${messages.map((m) => `  | ${m.name}`).join('\n')}`,
    `export type MessageByType = {\n${messages.map((m) => `  '${m.type}': ${m.name}`).join('\n')}\n}`,
    `export const defsSchema = ${json(defsDocument)}`,
    `export const inferenceRequestSchema = ${json(readJson(join(root, 'schemas/inference-request.json')))}`,
    `export const configSchema = ${json(readJson(join(root, 'schemas/config.json')))}`,
    `export const messageSchemas = {\n${messages
      .map((m) => `  '${m.type}': ${json(m.schema).replaceAll('\n', '\n  ')},`)
      .join('\n')}\n}`,
    `export const configDocument = ${json(readJson(join(root, 'config/probono.json')))}`,
  ]
  return `${parts.join('\n\n')}\n`
}

function validFixtureFiles(root: string): string[] {
  const fixturesRoot = join(root, 'fixtures')
  return readdirSync(fixturesRoot, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => relative(fixturesRoot, join(entry.parentPath, entry.name)))
    .filter((path) => path.split('/')[1] === 'valid')
    .sort()
}

export function renderExpectedCanonical(root: string): string {
  const entries = validFixtureFiles(root).map((path) => {
    const canonical = canonicalize(readJson(join(root, 'fixtures', path)))
    return [path, { canonical, sha256: sha256Hex(canonical) }] as const
  })
  return `${json(Object.fromEntries(entries))}\n`
}

import { randomBytes } from 'node:crypto'
import { defsSchema } from '@probono/shared'

export const grantIdPattern = new RegExp(defsSchema.$defs.id.pattern)

export function newGrantId(): string {
  return `grant-${randomBytes(8).toString('hex')}`
}

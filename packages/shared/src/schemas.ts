import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import {
  configSchema,
  defsSchema,
  inferenceRequestSchema,
  type MessageByType,
  messageSchemas,
  messageTypes,
} from './generated.ts'

export type MessageType = keyof MessageByType

const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: false })
ajv.addSchema(defsSchema)

export const validateConfig = ajv.compile(configSchema)
export const validateInferenceRequestShape = ajv.compile(inferenceRequestSchema)

const messageValidators = Object.fromEntries(
  messageTypes.map((type) => [type, ajv.compile(messageSchemas[type])]),
) as Record<MessageType, ValidateFunction>

export function isMessageType(value: unknown): value is MessageType {
  return typeof value === 'string' && Object.hasOwn(messageValidators, value)
}

export function messageValidator(type: MessageType): ValidateFunction {
  return messageValidators[type]
}

export function describeErrors(validate: ValidateFunction): string {
  return ajv.errorsText(validate.errors, { dataVar: 'message' })
}

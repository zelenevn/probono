// Client-side checks for the application forms (lab, donor, provider). The platform API repeats
// them and also checks the accounts on the Mirror Node.

import type { ApplicationRole } from './message'

export const DESCRIPTION_MAX = 400
export const NOTE_MAX = 280
export const MODELS_MAX = 10

export type FormValues = Record<string, string>
export type FieldErrors = Record<string, string>

const LABEL = /^[a-z0-9-]{3,32}$/
const HEDERA_ACCOUNT = /^\d+\.\d+\.\d+$/
// Deliberately loose: one @, no spaces, a dot in the domain. The reviewer writes back anyway.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/

export const isValidLabel = (label: string) =>
  LABEL.test(label) && !label.startsWith('-') && !label.endsWith('-')

export const isValidHederaAccount = (id: string) => HEDERA_ACCOUNT.test(id)

export const isValidEmail = (email: string) => EMAIL.test(email)

const httpUrl = (url: string) => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed : null
  } catch {
    return null
  }
}

export function isValidWebsite(url: string): boolean {
  return httpUrl(url)?.hostname.includes('.') ?? false
}

/** An OpenAI-style base URL, http or https, without query or fragment. */
export function isValidEndpoint(url: string): boolean {
  const parsed = httpUrl(url)
  return parsed !== null && parsed.hostname !== '' && !parsed.search && !parsed.hash
}

/** Comma-separated model names, trimmed, empty entries dropped. */
export const splitModels = (text: string) =>
  text
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)

export function modelsProblem(text: string): string | null {
  const models = splitModels(text)
  if (models.length === 0) return 'Name at least one model, like llama3.2:3b.'
  if (models.length > MODELS_MAX) return `List at most ${MODELS_MAX} models.`
  const bad = models.find((m) => !MODEL.test(m))
  if (bad) return `"${bad}" is not a model name. Use letters, digits and . _ : / @ -`
  if (new Set(models).size !== models.length) return 'Each model once.'
  return null
}

const nameCheck = (value: string, what: string) => {
  const name = value.trim()
  if (name.length < 2) return `Enter ${what}.`
  if (name.length > 120) return 'Keep the name under 120 characters.'
  return null
}

function common(form: FormValues, errors: FieldErrors) {
  if (!isValidWebsite((form.website ?? '').trim()))
    errors.website = 'Enter a full web address starting with https://.'
  if (!isValidEmail((form.email ?? '').trim()))
    errors.email = 'Enter an email address like name@example.org.'
  if (!isValidLabel(form.label ?? ''))
    errors.label =
      'Use 3 to 32 lowercase letters, digits or hyphens, not starting or ending with a hyphen.'
  if (!isValidHederaAccount((form.agentAccount ?? '').trim()))
    errors.agentAccount = 'Enter a Hedera account ID like 0.0.123456.'
}

/** Errors by field name; empty when the form can be signed. */
export function validateForm(role: ApplicationRole, form: FormValues): FieldErrors {
  const errors: FieldErrors = {}
  const put = (field: string, problem: string | null) => {
    if (problem) errors[field] = problem
  }
  if (role === 'lab') {
    put('labName', nameCheck(form.labName ?? '', 'your lab name'))
    common(form, errors)
    const description = (form.description ?? '').trim()
    if (description.length < 20) errors.description = 'Describe your research in a sentence or two.'
    else if (description.length > DESCRIPTION_MAX)
      errors.description = `Keep it to ${DESCRIPTION_MAX} characters.`
  } else if (role === 'donor') {
    put('donorName', nameCheck(form.donorName ?? '', 'your name or your organisation’s name'))
    common(form, errors)
    if ((form.note ?? '').trim().length > NOTE_MAX)
      errors.note = `Keep the note to ${NOTE_MAX} characters.`
  } else {
    put('providerName', nameCheck(form.providerName ?? '', 'your name or your company’s name'))
    common(form, errors)
    if (!isValidEndpoint((form.endpoint ?? '').trim()))
      errors.endpoint = 'Enter the gateway’s base address, like https://gateway.example.org/v1.'
    put('models', modelsProblem(form.models ?? ''))
  }
  return errors
}

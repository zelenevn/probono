import {
  isValidEmail,
  isValidHederaAccount,
  isValidLabel,
  isValidWebsite,
} from '../labs/validation'

// Client-side checks for the donor application. The receiving backend repeats them.

export const DONOR_PARENT = 'donors.probono.eth'
export const NOTE_MAX = 280
export const FIELDS_MAX = 200

export type DonorApplicationForm = {
  donorName: string
  website: string
  email: string
  label: string
  agentAccount: string
  researchFields: string
  budgetHbar: string
  note: string
}

export const DONOR_FIELD_ORDER = [
  'donorName',
  'website',
  'email',
  'label',
  'agentAccount',
  'researchFields',
  'budgetHbar',
  'note',
] as const

export type DonorFieldErrors = Partial<Record<keyof DonorApplicationForm, string>>

export const donorEnsName = (label: string) => `${label}.${DONOR_PARENT}`

/** HBAR has 8 decimals (tinybars). A positive amount, no exponent or grouping. */
const HBAR = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,8})?$/
export const isValidHbar = (value: string) => HBAR.test(value) && Number(value) > 0

export function validateDonorApplication(form: DonorApplicationForm): DonorFieldErrors {
  const errors: DonorFieldErrors = {}
  const name = form.donorName.trim()
  if (name.length < 2) errors.donorName = 'Enter your name or your organisation’s name.'
  else if (name.length > 120) errors.donorName = 'Keep the name under 120 characters.'

  if (!isValidWebsite(form.website.trim()))
    errors.website = 'Enter a full web address starting with https://.'

  if (!isValidEmail(form.email.trim())) errors.email = 'Enter an email address like name@fund.org.'

  if (!isValidLabel(form.label))
    errors.label =
      'Use 3 to 32 lowercase letters, digits or hyphens, not starting or ending with a hyphen.'

  if (!isValidHederaAccount(form.agentAccount.trim()))
    errors.agentAccount = 'Enter a Hedera account ID like 0.0.123456.'

  const fields = form.researchFields.trim()
  if (fields.length < 3) errors.researchFields = 'Name at least one research field.'
  else if (fields.length > FIELDS_MAX)
    errors.researchFields = `Keep it to ${FIELDS_MAX} characters.`

  if (!isValidHbar(form.budgetHbar.trim()))
    errors.budgetHbar = 'Enter an amount of HBAR greater than 0, like 2500 or 12.5.'

  if (form.note.trim().length > NOTE_MAX) errors.note = `Keep the note to ${NOTE_MAX} characters.`

  return errors
}

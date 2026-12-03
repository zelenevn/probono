// Client-side checks for the lab application form. The Worker repeats them
// and also checks the agent account on the Mirror Node.

export const LAB_PARENT = 'labs.probono.eth'
export const DESCRIPTION_MAX = 400

export type ApplicationForm = {
  labName: string
  website: string
  email: string
  label: string
  agentAccount: string
  description: string
}

export type FieldErrors = Partial<Record<keyof ApplicationForm, string>>

const LABEL = /^[a-z0-9-]{3,32}$/
const HEDERA_ACCOUNT = /^\d+\.\d+\.\d+$/
// Deliberately loose: one @, no spaces, a dot in the domain. The reviewer writes back anyway.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export const isValidLabel = (label: string) =>
  LABEL.test(label) && !label.startsWith('-') && !label.endsWith('-')

export const isValidHederaAccount = (id: string) => HEDERA_ACCOUNT.test(id)

export const isValidEmail = (email: string) => EMAIL.test(email)

export function isValidWebsite(url: string): boolean {
  try {
    const parsed = new URL(url)
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.includes('.')
    )
  } catch {
    return false
  }
}

export const labEnsName = (label: string) => `${label}.${LAB_PARENT}`

export function validateApplication(form: ApplicationForm): FieldErrors {
  const errors: FieldErrors = {}
  const labName = form.labName.trim()
  if (labName.length < 2) errors.labName = 'Enter your lab name.'
  else if (labName.length > 120) errors.labName = 'Keep the lab name under 120 characters.'

  if (!isValidWebsite(form.website.trim()))
    errors.website = 'Enter a full web address starting with https://.'

  if (!isValidEmail(form.email.trim())) errors.email = 'Enter an email address like name@lab.org.'

  if (!isValidLabel(form.label))
    errors.label =
      'Use 3 to 32 lowercase letters, digits or hyphens, not starting or ending with a hyphen.'

  if (!isValidHederaAccount(form.agentAccount.trim()))
    errors.agentAccount = 'Enter a Hedera account ID like 0.0.123456.'

  const description = form.description.trim()
  if (description.length < 20) errors.description = 'Describe your research in a sentence or two.'
  else if (description.length > DESCRIPTION_MAX)
    errors.description = `Keep it to ${DESCRIPTION_MAX} characters.`

  return errors
}

/** "612.4 USDC" from formatAmount → { value: "612.40", symbol: "USDC" }: at least two decimals for tables. */
export function splitAmount(formatted: string): { value: string; symbol: string } {
  const space = formatted.lastIndexOf(' ')
  const number = space === -1 ? formatted : formatted.slice(0, space)
  const symbol = space === -1 ? '' : formatted.slice(space + 1)
  const [whole = '0', fraction = ''] = number.split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return { value: `${grouped}.${fraction.padEnd(2, '0')}`, symbol }
}

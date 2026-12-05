import type { ApplicationRole } from './message'
import { DESCRIPTION_MAX, NOTE_MAX } from './validation'

// What differs between the three applications. Everything else (wallet, signing, sending,
// status, next steps) is one shared screen: ApplyScreen.tsx.

export type FieldSpec = {
  name: string
  label: string
  kind: 'text' | 'url' | 'email' | 'textarea' | 'label' | 'account'
  placeholder?: string
  hint?: string
  autoComplete?: string
  /** Shown next to the field's length, for textareas with a limit. */
  max?: number
  /** Laid out in pairs on wide screens. */
  pair?: boolean
}

export type RoleSpec = {
  role: ApplicationRole
  /** Key into config.ens: the parent name. */
  parent: 'labs' | 'donors' | 'providers'
  title: string
  lede: (parent: string) => string
  formTitle: string
  fields: FieldSpec[]
  /** Where "Work in the browser" leads once the name is issued. */
  browserPath: string
}

const WEBSITE: FieldSpec = {
  name: 'website',
  label: 'Website',
  kind: 'url',
  placeholder: 'https://example.org',
  autoComplete: 'url',
  pair: true,
}
const EMAIL: FieldSpec = {
  name: 'email',
  label: 'Contact email',
  kind: 'email',
  hint: 'Only reviewers see this. We write to you about your application.',
  autoComplete: 'email',
}
const LABEL: FieldSpec = { name: 'label', label: 'Requested name', kind: 'label' }
const AGENT: FieldSpec = { name: 'agentAccount', label: 'Agent account ID', kind: 'account' }

export const ROLES: Record<ApplicationRole, RoleSpec> = {
  lab: {
    role: 'lab',
    parent: 'labs',
    title: 'Apply as a lab',
    lede: (parent) =>
      `Get a name under ${parent} so donors can fund your compute. Your application and its review are public.`,
    formTitle: 'Tell us about your lab',
    fields: [
      {
        name: 'labName',
        label: 'Lab name',
        kind: 'text',
        placeholder: 'Halvorsen Genomics Lab',
        autoComplete: 'organization',
        pair: true,
      },
      WEBSITE,
      EMAIL,
      { ...LABEL, placeholder: 'genomics-lab' },
      { ...AGENT, placeholder: '0.0.4823117' },
      {
        name: 'description',
        label: 'Research description',
        kind: 'textarea',
        hint: 'Shown on your public lab page.',
        max: DESCRIPTION_MAX,
      },
    ],
    browserPath: '/lab/workspace',
  },
  donor: {
    role: 'donor',
    parent: 'donors',
    title: 'Apply to donate',
    lede: (parent) =>
      `Get a name under ${parent}. Labs and reviewers see who funds their requests, and every gift is public.`,
    formTitle: 'Tell us about your giving',
    fields: [
      {
        name: 'donorName',
        label: 'Donor or organisation name',
        kind: 'text',
        placeholder: 'Northwind Science Fund',
        autoComplete: 'organization',
        pair: true,
      },
      WEBSITE,
      EMAIL,
      { ...LABEL, placeholder: 'northwind' },
      { ...AGENT, placeholder: '0.0.4823200' },
      {
        name: 'note',
        label: 'Short note (optional)',
        kind: 'textarea',
        hint: 'For reviewers.',
        max: NOTE_MAX,
      },
    ],
    browserPath: '/',
  },
  provider: {
    role: 'provider',
    parent: 'providers',
    title: 'Apply as a provider',
    lede: (parent) =>
      `Get a name under ${parent} and sell model calls to labs, paid per call in USDC on Hedera. Approved providers appear in the public directory.`,
    formTitle: 'Tell us about your gateway',
    fields: [
      {
        name: 'providerName',
        label: 'Provider name',
        kind: 'text',
        placeholder: 'Node A Compute',
        autoComplete: 'organization',
        pair: true,
      },
      WEBSITE,
      EMAIL,
      { ...LABEL, placeholder: 'node-a' },
      { ...AGENT, label: 'Payment account ID', placeholder: '0.0.4823300' },
      {
        name: 'endpoint',
        label: 'Gateway base URL',
        kind: 'url',
        placeholder: 'https://gateway.example.org/v1',
        hint: 'The OpenAI-style base address of your provider gateway, http or https.',
      },
      {
        name: 'models',
        label: 'Models',
        kind: 'text',
        placeholder: 'llama3.2:3b, qwen2.5:7b',
        hint: 'Separate models with commas, exactly as your gateway names them.',
      },
    ],
    browserPath: '/providers',
  },
}

export const emptyForm = (spec: RoleSpec): Record<string, string> =>
  Object.fromEntries(spec.fields.map((f) => [f.name, '']))

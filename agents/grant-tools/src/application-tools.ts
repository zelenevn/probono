import { applicationRoles } from '@probono/tools'
import { z } from 'zod'
import { REFUSALS_ARE_RESULTS } from './fields.ts'
import { defineTool, type ToolSpec } from './tools.ts'

const applicationId = z
  .string()
  .regex(/^app-[0-9a-f]{16}$/, 'an application ID like app-0123456789abcdef')

const applyForName = defineTool({
  name: 'apply_for_name',
  title: 'Apply for a Probono name',
  description: `Apply to the Probono platform for a name: a lab name under labs.probono.eth, a donor name under donors.probono.eth or a provider name under providers.probono.eth. Give the role, the label (the first part of the name, lowercase letters, digits and inner hyphens), and the form's other fields as plain text, such as labName, website, email and description for a lab, donorName and website for a donor, or endpoint (an http or https base URL for the OpenAI form) and models (comma-separated) for a provider. The name points to this agent's own account unless agent_account names another. The application is signed with this agent's account key and reviewed by a person; read where it stands with application_status. Use it once, before the agent has a name; it needs no name setting. Moves no money and posts nothing to the ledger. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  input: z.object({
    role: z.enum(applicationRoles).describe('lab, donor or provider'),
    label: z.string().min(1).max(63).describe('The first part of the requested name, like amr-lab'),
    agent_account: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/, 'an account ID like 0.0.1234')
      .optional()
      .describe('The account the name will point to; leave out for this agent’s own account'),
    fields: z
      .record(z.string(), z.string().min(1).max(2_000))
      .default({})
      .describe('The form’s other fields as name and text, like { "labName": "AMR Lab" }'),
  }),
  run: async (input, { backend }) => {
    const applied = await backend.apply({
      role: input.role,
      label: input.label,
      ...(input.agent_account === undefined ? {} : { agentAccount: input.agent_account }),
      fields: input.fields,
    })
    return {
      data: {
        applicationId: applied.id,
        status: applied.status,
        ensName: applied.ensName,
        applicantAccount: applied.applicantAccount,
        agentAccount: applied.agentAccount,
      },
    }
  },
})

const applicationStatus = defineTool({
  name: 'application_status',
  title: 'Read where a name application stands',
  description: `Read the name applications this agent's account has made, newest first, or only the one whose application_id you give. Each has its status: submitted (waiting for review), approved (the name is being issued), name_issued (the name now points to the agent account; set it as this agent's name and carry on) or rejected. Free and read-only; it needs no name setting. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({ application_id: applicationId.optional() }),
  run: async (input, { backend }) => ({
    data: await backend.applications(input.application_id),
  }),
})

export const applicationTools: readonly ToolSpec[] = [applyForName, applicationStatus]

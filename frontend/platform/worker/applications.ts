// /api/applications: signed lab, donor and provider applications from the platform.
//
// INTERIM. The backend that verifies, stores and approves applications is not decided yet
// (Nikolay sends instructions). Until then this route only checks the payload's shape, logs it
// with console.log (visible in the Worker's Cloudflare logs) and answers 202 with a reference
// id. It does NOT verify the signature and does NOT store anything: no D1 yet. Applicants can
// copy their signed application from the page so an admin can process it by hand. It answers
// like the platform API (POST /applications → 201 { id, status: 'submitted' }, errors as
// { error, detail } with payload_invalid), so the platform can use either.
//
// Payload (see platform/src/features/applications/submit.ts):
//   { role: 'lab' | 'donor' | 'provider', form: Record<string, string>, message: string,
//     signatureMap: string (base64), accountId: '0.0.x' }

const MAX_BODY_BYTES = 16 * 1024
const MAX_FIELDS = 20
const MAX_FIELD_LENGTH = 2000
const ACCOUNT_ID = /^\d+\.\d+\.\d+$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/

export type ApplicationPayload = {
  role: 'lab' | 'donor' | 'provider'
  form: Record<string, string>
  message: string
  signatureMap: string
  accountId: string
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Shape checks only: a list of problems, empty when the payload looks right. */
export function payloadProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['body must be a JSON object']
  const problems: string[] = []
  const { role, form, message, signatureMap, accountId } = value

  const knownRole = role === 'lab' || role === 'donor' || role === 'provider'
  if (!knownRole) problems.push("role must be 'lab', 'donor' or 'provider'")

  if (!isRecord(form)) problems.push('form must be an object')
  else {
    const entries = Object.entries(form)
    if (entries.length === 0 || entries.length > MAX_FIELDS)
      problems.push(`form must have 1 to ${MAX_FIELDS} fields`)
    for (const [key, field] of entries) {
      if (!FIELD_NAME.test(key)) problems.push(`form field name ${JSON.stringify(key)} is invalid`)
      else if (typeof field !== 'string' || field.length > MAX_FIELD_LENGTH)
        problems.push(`form.${key} must be a string of at most ${MAX_FIELD_LENGTH} characters`)
    }
  }

  if (typeof message !== 'string' || message.length === 0 || message.length > 4000)
    problems.push('message must be a non-empty string')
  else if (!message.includes('\nProbono application\n'))
    problems.push('message is not a Probono application')
  else if (knownRole) {
    if (!message.includes(`\nRole: ${role}\n`)) problems.push('message role does not match')
    if (typeof accountId === 'string' && !message.includes(`\nApplicant account: ${accountId}\n`))
      problems.push('message account does not match accountId')
  }

  if (
    typeof signatureMap !== 'string' ||
    signatureMap.length === 0 ||
    signatureMap.length > 4096 ||
    !BASE64.test(signatureMap)
  )
    problems.push('signatureMap must be a base64 string')

  if (typeof accountId !== 'string' || !ACCOUNT_ID.test(accountId))
    problems.push('accountId must look like 0.0.123')

  return problems
}

/** Handles /api/applications and /api/applications/:id. */
export async function handleApplications(request: Request, pathname: string): Promise<Response> {
  if (pathname === '/api/applications' || pathname === '/api/applications/') {
    if (request.method !== 'POST')
      return new Response(null, { status: 405, headers: { allow: 'POST' } })

    const length = Number(request.headers.get('content-length') ?? '0')
    if (length > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413)
    const text = await request.text()
    if (text.length > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413)

    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return json({ error: 'payload_invalid', detail: 'The body is not JSON.' }, 400)
    }
    const problems = payloadProblems(body)
    if (problems.length > 0)
      return json({ error: 'payload_invalid', detail: problems.join('; ') }, 400)

    const payload = body as ApplicationPayload
    const id = `app-${crypto.randomUUID()}`
    // Not stored: the log line is the only server-side record until the backend is decided.
    console.log(
      JSON.stringify({
        event: 'application_received',
        id,
        receivedAt: new Date().toISOString(),
        stored: false,
        verified: false,
        payload,
      }),
    )
    return json({ id, status: 'submitted' }, 201)
  }

  // GET /api/applications/:id: nothing is stored yet, so no application can be found.
  if (request.method === 'GET' || request.method === 'HEAD')
    return json(
      { error: 'not_stored_yet', detail: 'Applications are not stored until the backend ships.' },
      404,
    )
  return new Response(null, { status: 405, headers: { allow: 'GET' } })
}

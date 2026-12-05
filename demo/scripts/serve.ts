import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { REPORT_PORT, reportsDir } from './stack.ts'

const reportName = /^\/reports\/(grant-[a-z0-9-]{4,40}\.html)$/

export function reportServer(port = REPORT_PORT): Promise<Server> {
  const server = createServer(async (request, response) => {
    const name = reportName.exec(request.url ?? '')?.[1]
    if (request.method !== 'GET' || !name) {
      response.writeHead(404).end()
      return
    }
    try {
      const body = await readFile(join(reportsDir, name))
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body)
    } catch {
      response.writeHead(404).end()
    }
  })
  return new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(port, '127.0.0.1', () => done(server))
  })
}

// HTTP front for a Store: POST /v1/<operation>, bearer token, JSON in and out. Chunks travel as raw bytes.
import { createServer, type IncomingMessage } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { sha256 } from './content.ts'
import { HubError, type Args, type Op, type Store } from './store.ts'

const MAX_BODY = 32 * 1024 * 1024

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > MAX_BODY) throw new HubError('Request too large', 413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body
  try { body = JSON.parse((await readBody(req)).toString() || '{}') } catch { throw new HubError('Invalid JSON') }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HubError('Expected a JSON object')
  return body
}

/** adminHash is the SHA-256 of the token that may create workspaces remotely; without it that endpoint is off. */
export function createHub(store: Store, { adminHash }: { adminHash?: string } = {}) {
  return createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(status === 413 && { connection: 'close' }) })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true })
      const op = req.method === 'POST' && req.url?.match(/^\/v1\/(\w+)$/)?.[1]
      if (!op) throw new HubError('Not found', 404)
      const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
      if (op === 'createWorkspace') {
        if (!adminHash || !token || !timingSafeEqual(Buffer.from(sha256(token)), Buffer.from(adminHash))) throw new HubError('Admin token required', 401)
        const { name, owner } = await readJson(req)
        return send(200, store.createWorkspace(name as string, owner as string)) // checked there
      }
      const agent = String(req.headers['x-baton-agent'] ?? '')
      store.authenticate(token, agent) // before buffering the body
      const args = op === 'putChunk' ? { data: await readBody(req) } : await readJson(req)
      const gone = new AbortController()
      res.on('close', () => gone.abort())
      const result = await store.call(token, agent, op as Op, args as Args<Op>, gone.signal) // call() rejects unknown operations
      if (!Buffer.isBuffer(result)) return send(200, result)
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': result.length, 'cache-control': 'no-store' })
      res.end(result)
    } catch (error) {
      if (!(error instanceof HubError)) console.error(error)
      send(error instanceof HubError ? error.status : 500, { error: error instanceof HubError ? error.message : 'Internal error' })
    }
  })
}

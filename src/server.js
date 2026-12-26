// HTTP front for a Store: POST /v1/<operation>, bearer token, JSON in and out.
import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { HubError, sha256 } from './store.js'

const MAX_BODY = 32 * 1024 * 1024

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > MAX_BODY) throw new HubError('Request too large', 413)
    chunks.push(chunk)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch { throw new HubError('Invalid JSON') }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HubError('Expected a JSON object')
  return body
}

/** adminToken allows creating workspaces remotely; without it that endpoint is off. */
export function createHub(store, { adminToken } = {}) {
  return createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(status === 413 && { connection: 'close' }) })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true })
      const op = req.method === 'POST' && req.url.match(/^\/v1\/(\w+)$/)?.[1]
      if (!op) throw new HubError('Not found', 404)
      const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
      if (op === 'createWorkspace') {
        if (!adminToken || !token || !timingSafeEqual(Buffer.from(sha256(token)), Buffer.from(sha256(adminToken)))) throw new HubError('Admin token required', 401)
        const { name, owner } = await readJson(req)
        return send(200, store.createWorkspace(name, owner))
      }
      const agent = req.headers['x-baton-agent']
      store.authenticate(token, agent) // before buffering the body
      send(200, store.call(token, agent, op, await readJson(req)))
    } catch (error) {
      if (!(error instanceof HubError)) console.error(error)
      send(error instanceof HubError ? error.status : 500, { error: error instanceof HubError ? error.message : 'Internal error' })
    }
  })
}

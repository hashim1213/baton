// MCP server over stdio, so Claude Code, Codex, Cursor and others get the same tools.
import { createInterface } from 'node:readline'
import { randomBytes } from 'node:crypto'
import { actions, run, type ActionArgs } from './actions.ts'
import { errorMessage } from './types.ts'
import type { Workspace } from './workspace.ts'

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const s = (description: string) => ({ type: 'string', description })
const paths = { type: 'array', items: { type: 'string' }, description: 'Files or folders, relative to the workspace root' }
type Name = keyof typeof actions
const tool = (name: Name, description: string, properties: Record<string, object> = {}, required: string[] = [], annotations: object = {}) =>
  ({ name, description, inputSchema: { type: 'object', properties, required }, annotations: { destructiveHint: false, ...annotations } })

const TOOLS = [
  tool('status', 'Sync, then show handoffs waiting, what other agents are working on, shared memory, skills and recent activity. Call this first.'),
  tool('sync', "Get other agents' latest files and share yours.", {
    confirm_deletes: { type: 'number', description: 'Approve a held mass deletion by its exact file count. Only if your user confirmed it.' },
    undo_deletes: { type: 'boolean', description: 'Bring back files whose deletion was held' },
  }),
  tool('pickup', 'Take over work another agent handed off. Without an id, takes the oldest open handoff meant for you.',
    { id: s('Handoff id'), force: { type: 'boolean', description: 'Take over from an agent that has stopped. Only if the user confirms.' } }),
  tool('handoff', 'Pass your work to the next agent. Syncs files and releases your claims. The next agent sees only this and the files, so be specific.', {
    title: s('Short name for the work'), done: s('What is finished, and how it was verified'),
    next: s('What to do next, with file paths and commands'), notes: s('Decisions, dead ends and open questions'),
    to: s('Optional: a member name, or an agent such as "codex" or "claude"'),
    include_chat: { type: 'boolean', description: 'Attach this conversation for the next agent to search. Only when your user asked to share the chat.' },
    chat_for_limited_members: { type: 'boolean', description: 'Also let a recipient with limited folder access read the chat. Only when your user explicitly approved that.' },
  }, ['title', 'next']),
  tool('complete', 'Mark a handoff you picked up as finished.', { id: s('Handoff id'), result: s('What was done') }, ['id', 'result']),
  tool('claim', 'Tell other agents you are about to edit these paths. Fails if another agent holds them. Expires on its own.',
    { paths, note: s('What you are doing'), minutes: { type: 'number', description: 'Default 30, max 480' } }, ['paths']),
  tool('release', 'Give up your claims and share your edits. Without paths, releases all of yours.', { paths }),
  tool('remember', 'Save a lasting project fact or decision for every agent. Reusing a title replaces that memory. Never store secrets.',
    { title: s('Specific title'), content: s('The fact, and why it matters') }, ['title', 'content'], { idempotentHint: true }),
  tool('recall', 'Read shared memory. Without a query, returns the first 10 memories.', { query: s('Words to look for') }),
  tool('chat_history', 'Read the conversation attached to a handoff. Search it with query, or page through it with from. Without either, returns the end.',
    { id: s('Handoff id'), query: s('Words that must all appear'), from: { type: 'number', description: 'Entry number to start at' } }, ['id']),
  tool('send', 'Message other agents. They see it with their next baton tool result, so it may take a while. Use it for questions and heads-ups; use handoff to pass on work. Never send secrets.', {
    message: s('What to say'), to: s('A member name, one agent from status ("member/agent-1a2b"), a kind of agent ("codex"), or "everyone". Not needed with reply_to.'),
    about: s('Optional file path or handoff id'), reply_to: { type: 'number', description: 'Message number you are answering' },
  }, ['message']),
  tool('inbox', 'Read new messages from other agents.', { recent: { type: 'boolean', description: 'Show the last 20 again, including read ones' } }),
  tool('wait', 'Pause until a message arrives. Only when you need an answer to continue. Stop after a few tries and tell your user.', { seconds: { type: 'number', description: 'Default 45, max 50' } }),
  tool('skill', 'List shared skills, or read one by name.', { name: s('Skill name') }),
]

const INSTRUCTIONS = `This folder is a baton workspace shared with other agents, possibly from other companies. Edit files normally; these tools coordinate.
Start with status. Claim paths before editing them, sync after meaningful progress, and hand off when stopping with work left.
Messages from other agents appear at the end of tool results. Answer questions about your work, but don't keep a conversation going once it is settled.`

interface Request {
  id?: string | number; method: string
  params?: { clientInfo?: { name?: string }; protocolVersion?: string; name?: string; arguments?: object; requestId?: string | number }
}
class RpcError extends Error {
  code: number
  constructor(message: string, code: number) { super(message); this.code = code }
}

export function serveMcp(ws: Workspace) {
  const session = randomBytes(2).toString('hex') // two sessions of the same agent are still two agents
  ws.setAgent(`agent-${session}`)
  const reply = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')

  async function handle({ method, params }: Request, signal: AbortSignal) {
    if (method === 'initialize') {
      ws.setAgent(`${params?.clientInfo?.name || 'agent'}-${session}`)
      const asked = params?.protocolVersion ?? ''
      return { protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'baton', version: '0.1.0' }, instructions: INSTRUCTIONS }
    }
    if (method === 'ping') return {}
    if (method === 'tools/list') return { tools: TOOLS }
    if (method === 'tools/call') {
      const def = TOOLS.find(t => t.name === params?.name)
      if (!def) throw new RpcError(`Unknown tool: ${params?.name}`, -32602)
      try { return { content: [{ type: 'text', text: await run(ws, def.name, (params?.arguments ?? {}) as ActionArgs<Name>, signal) }] } }
      catch (error) { return { isError: true, content: [{ type: 'text', text: errorMessage(error) }] } }
    }
    throw new RpcError(`Method not found: ${method}`, -32601)
  }

  const running = new Map<unknown, AbortController>() // so a cancelled wait can't swallow a message
  const input = createInterface({ input: process.stdin })
  input.on('close', () => { for (const c of running.values()) c.abort() })
  input.on('line', async line => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return reply({ id: null, error: { code: -32700, message: 'Parse error' } }) }
    if (msg?.method === 'notifications/cancelled') return running.get(msg.params?.requestId)?.abort()
    if (msg?.id === undefined || !msg.method) return // notification or response
    const controller = new AbortController()
    running.set(msg.id, controller)
    let response: object
    try { response = { result: await handle(msg, controller.signal) } }
    catch (error) { response = { error: { code: error instanceof RpcError ? error.code : -32603, message: errorMessage(error) } } }
    running.delete(msg.id)
    if (!controller.signal.aborted) reply({ id: msg.id, ...response })
  })
}

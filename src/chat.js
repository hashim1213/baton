// Finds the calling agent's own session on disk and turns it into a shareable transcript.
// Kept: what the user and agent said, and which tools ran. Left out: reasoning, system prompts and
// tool output, which can hold the contents of files the reader has no access to.
import * as fs from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const RECENT = 24 * 3600_000, MAX_SESSION = 200 * 1024 * 1024, MAX_ENTRY = 8000, MAX_TOTAL = 1_000_000

const parse = text => text.split('\n').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
const visible = text => text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
const toolLine = (name, input) => `${name} ${typeof input === 'string' ? input : JSON.stringify(input ?? {})}`

const FORMATS = {
  claude: {
    dir: () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'),
    session: () => process.env.CLAUDE_CODE_SESSION_ID,
    cwd: rows => rows.find(r => r.cwd)?.cwd,
    entries: rows => rows.filter(r => ['user', 'assistant'].includes(r.type) && !r.isMeta && !r.isSidechain).flatMap(r => {
      const content = r.message?.content, blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? []
      return blocks.flatMap(b => b.type === 'text' ? [{ role: r.type, text: visible(b.text) }]
        : b.type === 'tool_use' ? [{ role: 'tool', text: toolLine(b.name, b.input) }] : [])
    }),
  },
  codex: {
    dir: () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions'),
    session: () => process.env.CODEX_THREAD_ID,
    cwd: rows => rows.find(r => r.type === 'session_meta')?.payload.cwd,
    entries: rows => rows.filter(r => r.type === 'response_item').flatMap(({ payload: p }) => {
      if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) return (p.content ?? [])
        // Codex injects its environment and AGENTS.md as user messages.
        .filter(c => c.text && !(p.role === 'user' && /^\s*(<[a-z_]+[ >]|# AGENTS\.md instructions)/i.test(c.text)))
        .map(c => ({ role: p.role, text: visible(c.text) }))
      if (['function_call', 'custom_tool_call'].includes(p.type)) return [{ role: 'tool', text: toolLine(p.name, p.arguments ?? p.input) }]
      return []
    }),
  },
}

const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk|pk|rk)[-_][\w-]{16,}/g, /\bgh[pousr]_\w{20,}/g, /\bgithub_pat_\w{20,}/g, /\bglpat-[\w-]{16,}/g, /\bnpm_\w{20,}/g,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, /\bAIza[\w-]{30,}/g, /\bxox[a-z]-[\w-]{10,}/g, /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  /(?<=\bBearer\s+)[\w.~+/=-]{12,}/gi, /(?<=:\/\/[^\s:/@]*:)[^\s@/]+(?=@)/g, /(?<=https?:\/\/[^\s#]*#)[\w-]{32}\b/g,
  /(?<=\b[\w-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)\b["']?\s*[:=]\s*\\?["']?)[^\s"'\\,;]{6,}/gi,
]

/** Values from this folder's .env files, so they're caught whatever they look like. */
function envValues(root) {
  const values = []
  for (const name of fs.readdirSync(root).filter(n => /^\.env(\.|$)/.test(n) && !/example|sample|template/.test(n))) {
    try {
      for (const line of fs.readFileSync(join(root, name), 'utf8').split('\n')) {
        const value = line.match(/^\s*(?:export\s+)?[\w.]+\s*=\s*(.*?)\s*$/)?.[1].replace(/^(["'])(.*)\1$/, '$2')
        if (value?.length >= 8) values.push(value)
      }
    } catch {}
  }
  return values.sort((a, b) => b.length - a.length)
}

export function redact(text, known = []) {
  for (const value of known) text = text.replaceAll(value, '[removed]')
  for (const pattern of PATTERNS) text = text.replace(pattern, '[removed]')
  return text
}

/** `actor` is this session's baton identity; `status` prints it, so it marks the right transcript. */
export function captureChat(ws, actor) {
  const kind = Object.keys(FORMATS).find(k => ws.agent.startsWith(k)) ?? Object.keys(FORMATS).find(k => FORMATS[k].session())
  const format = FORMATS[kind]
  if (!format) throw new Error('Sharing chat history only works from Claude Code or Codex')
  const dir = format.dir(), known = [ws.config.token, ...envValues(ws.root)]
  const files = !fs.existsSync(dir) ? [] : fs.readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.jsonl') && !f.includes('subagents')).map(f => join(dir, f))
    .filter(f => { const s = fs.statSync(f, { throwIfNoEntry: false }); return s && Date.now() - s.mtimeMs < RECENT && s.size < MAX_SESSION })

  const id = format.session(), marker = `You are ${actor} (`
  let found = id ? files.filter(f => f.endsWith(`${id}.jsonl`)) : []
  if (!found.length) found = files.filter(f => fs.readFileSync(f, 'utf8').includes(marker))
  if (found.length !== 1) throw new Error("Can't tell which chat is this one, so nothing was shared. Call status, then try again.")

  const rows = parse(fs.readFileSync(found[0], 'utf8'))
  let cwd = format.cwd(rows)
  try { cwd = fs.realpathSync(cwd) } catch {}
  // A chat begun elsewhere may cover other projects.
  if (cwd !== ws.root && !cwd?.startsWith(ws.root + '/')) throw new Error('This chat was started outside the workspace folder, so it may cover other projects. Nothing was shared.')

  // Redact before shortening, so a secret can't survive by being cut in half.
  const entries = format.entries(rows).filter(e => e.text).map(({ role, text }) => {
    const clean = redact(text, known), max = role === 'tool' ? 300 : MAX_ENTRY
    return { role, text: clean.length > max ? `${clean.slice(0, max)}… [shortened]` : clean }
  })
  if (!entries.length) throw new Error('This chat has no messages to share yet')
  let total = 0, start = entries.length
  while (start > 0 && (total += entries[start - 1].text.length) <= MAX_TOTAL) start--
  return entries.slice(start)
}

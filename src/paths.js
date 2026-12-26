// Path rules shared by hub and client. Both sides enforce them: neither trusts the other.

// Never synced. Either local state, or config that makes a tool run commands: syncing it
// would let one collaborator execute code on another's machine.
const BLOCKED_SEGMENTS = new Set(['.git', '.baton', '.claude', '.codex', '.cursor', '.vscode', '.idea', 'node_modules', '.spotlight-v100', '.trashes', '.fseventsd', '.temporaryitems'])
const BLOCKED_NAMES = [/^\.mcp\.json$/, /^\.envrc$/, /^\.env(\..+)?$/, /\.(pem|key|p12|pfx|jks|keystore)$/, /^id_(rsa|ed25519|ecdsa)$/, /\.baton-conflict-/, /\.baton-tmp-/, /^\.ds_store$/, /^\._/, /^\.nfs/]
const ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template'])

export function isSyncable(path) {
  if (typeof path !== 'string' || !path || path.length > 1024) return false
  if (/[\\\0-\x1f]/.test(path) || path.startsWith('/')) return false
  const parts = path.toLowerCase().split('/')
  // Trailing dots/spaces alias to another name on some filesystems.
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || p.includes(':') || BLOCKED_SEGMENTS.has(p))) return false
  const name = parts.at(-1)
  return ENV_TEMPLATES.has(name) || !BLOCKED_NAMES.some(re => re.test(name))
}

// Files that tell agents what to do. A guest who could edit these could steer everyone else's agents,
// so only the owner, or members invited with --instructions, may change them. Memory is treated as data and stays open.
const INSTRUCTION_NAMES = new Set(['agents.md', 'agents.override.md', 'claude.md', 'claude.local.md', 'gemini.md', 'skill.md', 'copilot-instructions.md', '.cursorrules', '.windsurfrules'])
export function isInstruction(path) {
  const parts = path.toLowerCase().split('/')
  if (INSTRUCTION_NAMES.has(parts.at(-1)) || parts.includes('.github')) return true
  const agents = parts.indexOf('.agents')
  return agents !== -1 && !(parts[agents + 1] === 'memory' && parts.length > agents + 2)
}

export const within = (path, dir) => dir === '.' || path === dir || path.startsWith(dir + '/')
export const overlaps = (a, b) => within(a, b) || within(b, a)
/** scope null = whole workspace; otherwise a list of files/directories. */
export const inScope = (path, scope) => !scope || scope.some(dir => within(path, dir))

export function cleanDir(input) {
  const path = String(input).trim().replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.'
  if (path.startsWith('/') || path.split('/').includes('..')) throw new Error(`Path must be relative to the workspace: ${input}`)
  return path
}

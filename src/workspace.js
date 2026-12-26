// A workspace on disk: config, hub connection, and two-way sync.
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { Store, HubError, MAX_FILE, sha256 } from './store.js'
import { isSyncable, isInstruction, inScope } from './paths.js'

const BATCH_BYTES = 8 * 1024 * 1024, BATCH_FILES = 500, HOLD_DELETES_OVER = 20
const sleep = ms => new Promise(r => setTimeout(r, ms))
export const localHubFile = () => join(process.env.BATON_HOME || join(homedir(), '.baton'), 'hub.db')

export function connect({ hub, token }, agent) {
  if (hub === 'local') {
    const store = new Store(localHubFile())
    return async (op, args) => store.call(token, agent, op, args)
  }
  return (op, args) => post(hub, token, op, args, agent)
}

export async function post(hub, token, op, args = {}, agent = 'cli') {
  let res
  try {
    res = await fetch(`${hub}/v1/${op}`, {
      method: 'POST', body: JSON.stringify(args), signal: AbortSignal.timeout(60_000), redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-baton-agent': agent },
    })
  } catch (error) { throw new HubError(`Can't reach the hub at ${hub} (${error.cause?.code || error.message})`, 503) }
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new HubError(body.error || `Hub returned ${res.status}`, res.status)
  return body
}

export function findRoot(start = process.cwd()) {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (fs.existsSync(join(dir, '.baton/config.json'))) return dir
    if (dir === parse(dir).root) throw new Error('Not in a baton workspace. Run `baton init` or `baton join` first.')
  }
}

function writeAtomic(file, data, mode = 0o644) {
  const tmp = join(dirname(file), `.baton-tmp-${randomBytes(4).toString('hex')}`)
  try { fs.writeFileSync(tmp, data, { mode, flag: 'wx' }); fs.renameSync(tmp, file) }
  catch (error) { fs.rmSync(tmp, { force: true }); throw error }
}

export class Workspace {
  static create(root, config) {
    const dir = join(root, '.baton')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(join(dir, '.gitignore'), '*\n') // holds the token; keep it out of git
    writeAtomic(join(dir, 'config.json'), JSON.stringify(config, null, 2), 0o600)
    return new Workspace(root)
  }

  constructor(root, agent = process.env.BATON_AGENT || 'cli') {
    this.root = fs.realpathSync(root)
    this.config = JSON.parse(fs.readFileSync(this.meta('config.json'), 'utf8'))
    this.setAgent(agent)
  }
  setAgent(agent) { this.agent = agent; this.hub = connect(this.config, agent) }
  meta(name) { return join(this.root, '.baton', name) }

  // --- disk ---------------------------------------------------------------

  /** Refuse to follow symlinks: a synced path must never reach outside the workspace. */
  locate(path) {
    if (!isSyncable(path)) throw new Error(`Refusing unsafe path: ${path}`)
    const parts = path.split('/')
    let dir = this.root
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part)
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Refusing to go through a symlink: ${path}`)
    }
    return join(dir, parts.at(-1))
  }

  /** Current content id, null if absent, or undefined if something that isn't a regular file is there. */
  identify(path) {
    const file = this.locate(path)
    let stat
    try { stat = fs.lstatSync(file, { throwIfNoEntry: false }) } catch (e) { if (e.code === 'ENOTDIR') return null; throw e }
    if (!stat) return null
    if (!stat.isFile()) return undefined
    return sha256(fs.readFileSync(file)) + (stat.mode & 0o100 ? 'x' : '')
  }

  /** Git does the listing (against an empty private index), so .gitignore rules behave exactly as in git. */
  scan(state, scope) {
    const gitDir = this.meta('git')
    if (!fs.existsSync(gitDir)) execFileSync('git', ['init', '-q', '--bare', gitDir], { stdio: 'pipe' })
    const args = [`--git-dir=${gitDir}`, `--work-tree=${this.root}`, '-c', 'core.quotepath=off', '-c', 'core.bare=false', 'ls-files', '-oz', '--exclude-standard']
    if (fs.existsSync(join(this.root, '.batonignore'))) args.push('--exclude-from=.batonignore')
    const listed = execFileSync('git', args, { cwd: this.root, maxBuffer: 1 << 28, stdio: 'pipe' }).toString().split('\0')

    const local = {}, skipped = new Map()
    const skip = (path, why) => skipped.set(path, `${path} (${why})`)
    const known = Object.keys(state.files).filter(p => state.files[p].id)
    // Known files that are now ignored but still on disk stay tracked; otherwise ignoring would delete them for everyone.
    for (const path of new Set([...listed, ...known])) {
      if (!path || path.endsWith('/') || !isSyncable(path) || !inScope(path, scope)) continue
      let stat
      try { stat = fs.lstatSync(this.locate(path), { throwIfNoEntry: false }) } catch { skip(path, 'inside a symlinked folder'); continue }
      if (!stat) continue
      if (!stat.isFile()) { skip(path, 'not a regular file'); continue }
      if (stat.size > MAX_FILE) { skip(path, 'over 10 MB'); continue }
      const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.mode}`
      const cached = state.stats[path]
      const id = cached?.stamp === stamp ? cached.id : this.identify(path)
      if (!id) continue
      // Don't cache very recent files: a second write could land within timestamp resolution.
      if (Date.now() - stat.mtimeMs > 2000) state.stats[path] = { stamp, id }
      else delete state.stats[path]
      local[path] = id
    }
    return { local, skipped }
  }

  write(path, data, id) {
    const file = this.locate(path)
    fs.mkdirSync(dirname(file), { recursive: true })
    writeAtomic(file, data, id.endsWith('x') ? 0o755 : 0o644)
  }
  remove(path) {
    fs.rmSync(this.locate(path), { force: true })
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) {
      try { fs.rmdirSync(join(this.root, dir)) } catch { break } // stops at the first non-empty folder
    }
  }

  // --- sync ---------------------------------------------------------------

  /** One sync at a time per folder, even with several agents in it. */
  async locked(fn) {
    const lock = this.meta('lock')
    for (let tries = 0; ; tries++) {
      try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); break } catch (e) {
        if (e.code !== 'EEXIST') throw e
        let pid = 0
        try { pid = Number(fs.readFileSync(lock, 'utf8')) } catch {}
        let alive = true
        if (pid) try { process.kill(pid, 0) } catch (err) { alive = err.code === 'EPERM' }
        if (!alive) { fs.rmSync(lock, { force: true }); continue }
        if (tries > 600) throw new Error(`Another sync has been running for a minute (process ${pid}). If it's stuck, delete ${lock}`)
        await sleep(100)
      }
    }
    try { return await fn() } finally { fs.rmSync(lock, { force: true }) }
  }

  loadState() {
    try { return JSON.parse(fs.readFileSync(this.meta('state.json'), 'utf8')) }
    catch (e) { if (e.code === 'ENOENT') return { seq: 0, files: {}, stats: {} }; throw e }
  }

  /** confirmDeletes: how many held deletions the user approved. undoDeletes: bring those files back instead. */
  sync({ confirmDeletes, undoDeletes = false } = {}) {
    return this.locked(async () => {
      const report = { pulled: [], pushed: [], merged: [], conflicts: [], skipped: [], held: [], readOnly: false }
      const state = this.loadState()
      const { role, scope, instructions } = await this.hub('whoami')
      try {
        for (let attempt = 0; attempt < 6; attempt++) {
          await this.pull(state, scope, report)
          if (role === 'reader') { report.readOnly = true; break }
          if (await this.push(state, { scope, instructions, confirmDeletes, undoDeletes }, report)) break
          if (attempt === 5) throw new Error('Files kept changing on the hub during sync; try again')
        }
      } finally { writeAtomic(this.meta('state.json'), JSON.stringify(state)) }
      for (const key of ['pulled', 'pushed', 'merged']) report[key] = [...new Set(report[key])].sort()
      return report
    })
  }

  async pull(state, scope, report) {
    const { seq, files } = await this.hub('changes', { since: state.seq })
    const { local } = this.scan(state, scope)
    const todo = files.filter(f => isSyncable(f.path))
    let failed = false
    const worker = async () => {
      for (let f; (f = todo.pop());) {
        try { await this.applyRemote(state, f, local[f.path] ?? null, report) }
        catch (error) {
          if (error instanceof HubError) throw error
          failed = true
          report.skipped.push(`${f.path} (${error.message})`)
        }
      }
    }
    await Promise.all(Array.from({ length: 8 }, worker))
    if (!failed) state.seq = seq // otherwise retry the whole range next time
  }

  async applyRemote(state, remote, scanned, report) {
    const { path, version, id } = remote
    const base = state.files[path] ?? { version: 0, id: null }
    if (version <= base.version) return
    const accept = () => { state.files[path] = { version, id } }
    const content = async v => Buffer.from((await this.hub('read', { path, version: v })).content, 'base64')

    if (scanned === id) return accept()
    const incoming = id && await content(version)
    if (incoming && sha256(incoming) !== id.slice(0, 64)) throw new Error('content does not match its checksum')
    const ancestor = scanned !== base.id && scanned && base.id && id ? await content(base.version) : null

    // Everything below is synchronous. Re-read first, in case an agent edited the file while we were downloading.
    const mine = this.identify(path)
    if (mine === undefined) throw new Error('something other than a regular file is in the way')
    if (mine === id) return accept()
    if (mine === base.id) {
      if (id) this.write(path, incoming, id); else this.remove(path)
      report.pulled.push(path)
      return accept()
    }
    if (!id) return accept()                                                        // deleted there, edited here: keep the edit
    if (!mine) { this.write(path, incoming, id); report.pulled.push(path); return accept() } // the reverse

    const ours = fs.readFileSync(this.locate(path))
    const merged = ancestor && merge(ours, ancestor, incoming)
    if (merged) {
      this.write(path, merged, id)
      report.merged.push(path)
    } else {
      // Never put conflict markers in live code: the shared version takes the path, ours is kept beside it.
      const copy = `${path}.baton-conflict-${randomBytes(3).toString('hex')}`
      fs.writeFileSync(join(this.root, copy), ours, { flag: 'wx' })
      this.write(path, incoming, id)
      report.conflicts.push({ path, yours: copy, theirs: remote.actor })
    }
    accept()
  }

  /** Returns false if someone else committed first and we need to pull again. */
  async push(state, { scope, instructions, confirmDeletes, undoDeletes }, report) {
    const { local, skipped } = this.scan(state, scope)
    for (const line of skipped.values()) if (!report.skipped.includes(line)) report.skipped.push(line)
    let paths = [...new Set([...Object.keys(local), ...Object.keys(state.files)])]
      .filter(p => !skipped.has(p) && inScope(p, scope) && (local[p] ?? null) !== (state.files[p]?.id ?? null))

    if (!instructions) {
      for (const p of paths.filter(isInstruction)) {
        const line = `${p} (only the owner can change agent instructions; your version stays on this machine)`
        if (!report.skipped.includes(line)) report.skipped.push(line)
      }
      paths = paths.filter(p => !isInstruction(p))
    }
    // A big wipe is more often a mistake than a wish, so it waits for a person.
    const deletes = paths.filter(p => !local[p])
    report.held = []
    if (undoDeletes) {
      for (const path of deletes) {
        const { version, id } = state.files[path]
        this.write(path, Buffer.from((await this.hub('read', { path, version })).content, 'base64'), id)
        report.pulled.push(path)
      }
    } else if (deletes.length > HOLD_DELETES_OVER && confirmDeletes !== deletes.length) report.held = deletes
    if (undoDeletes || report.held.length) paths = paths.filter(p => local[p])

    let batch = [], bytes = 0
    const flush = async () => {
      if (!batch.length) return true
      const result = await this.hub('commit', { changes: batch.map(({ id, ...change }) => change) })
      if (result.conflicts) return false
      for (const { path, id } of batch) { state.files[path] = { version: result.versions[path], id }; report.pushed.push(path) }
      batch = []; bytes = 0
      return true
    }
    for (const path of paths) {
      const base = state.files[path]?.version ?? 0
      const file = this.locate(path), stat = fs.lstatSync(file, { throwIfNoEntry: false })
      if (stat && (!stat.isFile() || stat.size > MAX_FILE)) continue
      if (!stat) {
        if (state.files[path]?.id) batch.push({ path, base, id: null, content: null })
      } else {
        const data = fs.readFileSync(file), executable = !!(stat.mode & 0o100)
        if (bytes + data.length > BATCH_BYTES && !await flush()) return false
        batch.push({ path, base, id: sha256(data) + (executable ? 'x' : ''), content: data.toString('base64'), executable })
        bytes += data.length
      }
      if (batch.length >= BATCH_FILES && !await flush()) return false
    }
    return flush()
  }

  async restore(path, version) {
    const { id, content } = await this.hub('read', { path, version })
    this.write(path, Buffer.from(content, 'base64'), id)
    return this.sync()
  }
}

/** Three-way text merge. Null if the edits overlap or any side is binary. */
function merge(ours, base, theirs) {
  if ([ours, base, theirs].some(b => b.includes(0))) return null
  const dir = fs.mkdtempSync(join(tmpdir(), 'baton-merge-'))
  try {
    const files = [ours, base, theirs].map((data, i) => { const f = join(dir, String(i)); fs.writeFileSync(f, data); return f })
    const result = spawnSync('git', ['merge-file', '-p', ...files], { maxBuffer: 1 << 28 })
    return result.status === 0 ? result.stdout : null
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

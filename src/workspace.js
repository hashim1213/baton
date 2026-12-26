// A workspace on disk: config, hub connection, and two-way sync.
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { CHUNK, contentHash, hashFile, sha256 } from './content.js'
import { Store, HubError } from './store.js'
import { askDrive, isRunning, readStatus } from './mount.js'
import { isSyncable, isInstruction, inScope } from './paths.js'

const BATCH_BYTES = 8 * 1024 * 1024, BATCH_FILES = 500, HOLD_DELETES_OVER = 20
export const MAX_SYNC_FILE = 2 * 1024 ** 3 // larger files belong on a mounted drive, which doesn't copy them
const INLINE = 1024 * 1024, MAX_MERGE = 4 * 1024 * 1024
const sleep = ms => new Promise(r => setTimeout(r, ms))
export const localHubFile = () => join(process.env.BATON_HOME || join(homedir(), '.baton'), 'hub.db')

export function connect({ hub, token }, agent) {
  if (hub === 'local') {
    const store = new Store(localHubFile())
    return async (op, args, signal) => store.call(token, agent, op, args, signal)
  }
  return (op, args, signal) => post(hub, token, op, args, agent, signal)
}

export async function post(hub, token, op, args = {}, agent = 'cli', signal) {
  const raw = Buffer.isBuffer(args.data), timeout = AbortSignal.timeout(120_000)
  let res
  try {
    res = await fetch(`${hub}/v1/${op}`, {
      method: 'POST', body: raw ? args.data : JSON.stringify(args), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': raw ? 'application/octet-stream' : 'application/json', 'x-baton-agent': agent },
    })
  } catch (error) { throw new HubError(`Can't reach the hub at ${hub} (${error.cause?.code || error.message})`, 503) }
  if (res.ok && res.headers.get('content-type') === 'application/octet-stream') return Buffer.from(await res.arrayBuffer())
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

const tmpName = dir => join(dir, `.baton-tmp-${randomBytes(4).toString('hex')}`)
function writeAtomic(file, data, mode = 0o644) {
  const tmp = tmpName(dirname(file))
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
    const fd = fs.openSync(file, 'r')
    try { return hashFile(fd).hash + (stat.mode & 0o100 ? 'x' : '') } finally { fs.closeSync(fd) }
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
      if (stat.size > MAX_SYNC_FILE) { skip(path, 'over 2 GB; use a mounted drive'); continue }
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

  /** Downloads a version into .baton/, checked against its id. Returns the temporary file. */
  async download(path, version, id) {
    const { size, chunks } = await this.hub('stat', { path, version })
    if (contentHash(size, chunks) !== id.slice(0, 64)) throw new Error('content does not match its checksum')
    const tmp = tmpName(this.meta('.')), fd = fs.openSync(tmp, 'wx', id.endsWith('x') ? 0o755 : 0o644)
    try {
      for (const [index, chunk] of chunks.entries()) {
        const data = await this.hub('readChunk', { path, version, index })
        if (sha256(data) !== chunk) throw new Error('content does not match its checksum')
        fs.writeSync(fd, data, 0, data.length, index * CHUNK)
      }
      return tmp
    } catch (error) { fs.rmSync(tmp, { force: true }); throw error }
    finally { fs.closeSync(fd) }
  }
  /** Moves a downloaded file into place in one step, so nobody sees half of it. */
  place(tmp, path) {
    const file = this.locate(path)
    fs.mkdirSync(dirname(file), { recursive: true })
    fs.renameSync(tmp, file)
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

  /** On a mounted drive, syncing happens by itself. This waits until everything written so far is shared. */
  async settleDrive({ confirmDeletes, undoDeletes }) {
    const dir = this.config.drive, read = () => readStatus(dir)
    if (!isRunning(read())) throw new Error('This drive is not mounted. Run `baton mounts` to check it.')
    if (confirmDeletes !== undefined || undoDeletes) askDrive(dir, { confirmDeletes, undoDeletes })
    const { role } = await this.hub('whoami'), before = new Set(read().unsaved)
    let status
    for (let i = 0; i < 100; i++) {
      await sleep(i < 5 ? 100 : 300)
      status = read() ?? status
      for (const p of status.unsaved) before.add(p)
      const stuck = new Set([...status.held, ...status.problems.map(p => p.path)])
      if (i >= 4 && (status.error || status.unsaved.every(p => stuck.has(p)))) break
    }
    if (status.error) throw new Error(`Your changes are saved on this machine but not shared yet: ${status.error}`)
    const left = new Set(status.unsaved)
    return { pulled: [], pushed: [...before].filter(p => !left.has(p)).sort(), merged: [], conflicts: [], held: status.held, readOnly: role === 'reader',
      skipped: [...status.problems.map(p => `${p.path} (${p.problem})`), ...status.unsaved.filter(p => !status.held.includes(p)).map(p => `${p} (still sending)`)] }
  }

  loadState() {
    try { return JSON.parse(fs.readFileSync(this.meta('state.json'), 'utf8')) }
    catch (e) { if (e.code === 'ENOENT') return { seq: 0, files: {}, stats: {} }; throw e }
  }

  /** confirmDeletes: how many held deletions the user approved. undoDeletes: bring those files back instead. */
  sync({ confirmDeletes, undoDeletes = false } = {}) {
    if (this.config.drive) return this.settleDrive({ confirmDeletes, undoDeletes })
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

  /** Calls onChange when files change here or on the hub. */
  async follow(onChange, signal) {
    let timer
    const soon = () => { clearTimeout(timer); timer = setTimeout(onChange, 300) }
    const watcher = fs.watch(this.root, { recursive: true }, (_, name) => { if (!name || !/^(\.baton|\.git|node_modules)(\/|$)|\.baton-tmp-/.test(name)) soon() })
    signal?.addEventListener('abort', () => { watcher.close(); clearTimeout(timer) })
    for (let since = this.loadState().seq; !signal?.aborted;) {
      try {
        const { seq } = await this.hub('watch', { since }, signal)
        if (seq > since) { since = seq; soon() }
      } catch (error) {
        if (signal?.aborted) break
        if (error.status === 401) throw error
        await sleep(3000)
        soon()
      }
    }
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

    if (scanned === id) return accept()
    const temps = []
    const fetch = async (v, contentId) => { const tmp = await this.download(path, v, contentId); temps.push(tmp); return tmp }
    try {
      const incoming = id && await fetch(version, id)
      const ancestor = scanned !== base.id && scanned && base.id && id && remote.size <= MAX_MERGE ? await fetch(base.version, base.id) : null

      // Everything below is synchronous. Re-read first, in case an agent edited the file while we were downloading.
      const mine = this.identify(path)
      if (mine === undefined) throw new Error('something other than a regular file is in the way')
      if (mine === id) return accept()
      if (mine === base.id) {
        if (id) this.place(incoming, path); else this.remove(path)
        report.pulled.push(path)
        return accept()
      }
      if (!id) return accept()                                                              // deleted there, edited here: keep the edit
      if (!mine) { this.place(incoming, path); report.pulled.push(path); return accept() }  // the reverse

      const file = this.locate(path)
      const merged = ancestor && merge(file, ancestor, incoming)
      if (merged) {
        writeAtomic(file, merged, id.endsWith('x') ? 0o755 : 0o644)
        report.merged.push(path)
      } else {
        // Never put conflict markers in live code: the shared version takes the path, ours is kept beside it.
        const copy = `${path}.baton-conflict-${randomBytes(3).toString('hex')}`
        fs.renameSync(file, join(this.root, copy))
        this.place(incoming, path)
        report.conflicts.push({ path, yours: copy, theirs: remote.actor })
      }
      accept()
    } finally { for (const tmp of temps) fs.rmSync(tmp, { force: true }) }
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
        this.place(await this.download(path, version, id), path)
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
      if (stat && (!stat.isFile() || stat.size > MAX_SYNC_FILE)) continue
      if (!stat) {
        if (state.files[path]?.id) batch.push({ path, base, id: null, content: null })
      } else {
        const executable = !!(stat.mode & 0o100)
        const change = stat.size <= INLINE ? inline(fs.readFileSync(file)) : await this.uploadLarge(file, path, state.files[path])
        if (!change) continue // it changed while uploading; the next sync takes it
        if (bytes + change.sent > BATCH_BYTES && !await flush()) return false
        const { sent, hash, ...body } = change
        batch.push({ path, base, id: hash + (executable ? 'x' : ''), executable, ...body })
        bytes += sent
      }
      if (batch.length >= BATCH_FILES && !await flush()) return false
    }
    return flush()
  }

  /** Sends only the chunks the hub doesn't already have in the version we started from. */
  async uploadLarge(file, path, known) {
    const fd = fs.openSync(file, 'r')
    try {
      const before = fs.fstatSync(fd), { size, chunks, hash } = hashFile(fd)
      const old = new Set(known?.id ? (await this.hub('stat', { path, version: known.version })).chunks : [])
      for (const [i, chunk] of chunks.entries()) {
        if (old.has(chunk)) continue
        const data = Buffer.alloc(Math.min(CHUNK, size - i * CHUNK))
        fs.readSync(fd, data, 0, data.length, i * CHUNK)
        if ((await this.hub('putChunk', { data })).chunk !== chunk) return null
        old.add(chunk)
      }
      const after = fs.fstatSync(fd)
      if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) return null
      return { size, chunks, hash, sent: 0, ...(known?.id && { reuse: { path, version: known.version } }) }
    } finally { fs.closeSync(fd) }
  }

  async restore(path, version) {
    const { id } = await this.hub('stat', { path, version })
    this.place(await this.download(path, version, id), path)
    return this.sync()
  }
}

const inline = data => ({ content: data.toString('base64'), hash: sha256(data), sent: data.length })

/** Three-way text merge of three files. Null if the edits overlap, or any side is binary or large. */
function merge(ours, base, theirs) {
  const files = [ours, base, theirs]
  if (files.some(f => fs.statSync(f).size > MAX_MERGE || fs.readFileSync(f).includes(0))) return null
  const result = spawnSync('git', ['merge-file', '-p', ...files], { maxBuffer: 1 << 28 })
  return result.status === 0 ? result.stdout : null
}

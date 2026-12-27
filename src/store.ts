// The hub: versioned files, claims, handoffs and activity, in one SQLite database.
// Used in-process for local workspaces and behind HTTP (server.ts) for shared ones.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import { CHUNK, contentHash, sha256 } from './content.ts'
import { isSyncable, isInstruction, inScope, overlaps, overlap, cleanDir } from './paths.ts'
import type { Activity, Change, ChatEntry, Claim, Context, FileEntry, Handoff, HiddenClaim, Message, Role, Scope, Version } from './types.ts'

export const MAX_FILE = 20 * 1024 ** 3
const MIN_FREE_DISK = 1024 ** 3, UPLOAD_LIFE = 24 * 3600_000
const MAX_CHAT = 6_000_000, MINUTE = 60_000
const MESSAGE_LIFE = 14 * 24 * 60 * MINUTE, GONE_AFTER = 10 * MINUTE
const SEND_LIMIT = 30 // per agent per 10 minutes, so two agents can't chat forever

export class HubError extends Error {
  status: number
  constructor(message: string, status = 400) { super(message); this.status = status }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS members(ws TEXT, name TEXT, token_hash TEXT UNIQUE, role TEXT NOT NULL, scope TEXT, instructions INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(ws, name));
-- Chunk data lives in files under objects/, next to the database.
CREATE TABLE IF NOT EXISTS contents(hash TEXT PRIMARY KEY, size INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS content_chunks(hash TEXT, idx INTEGER, chunk TEXT, PRIMARY KEY(hash, idx)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS content_chunks_chunk ON content_chunks(chunk);
CREATE TABLE IF NOT EXISTS uploads(ws TEXT, member TEXT, chunk TEXT, size INTEGER, at INTEGER, PRIMARY KEY(ws, member, chunk));
-- id = content hash (see content.ts), plus "x" if executable; NULL = deleted.
CREATE TABLE IF NOT EXISTS files(ws TEXT, path TEXT, version INTEGER, id TEXT, seq INTEGER, actor TEXT, at INTEGER, PRIMARY KEY(ws, path));
CREATE INDEX IF NOT EXISTS files_seq ON files(ws, seq);
CREATE TABLE IF NOT EXISTS versions(ws TEXT, path TEXT, version INTEGER, id TEXT, seq INTEGER, actor TEXT, at INTEGER, PRIMARY KEY(ws, path, version));
CREATE TABLE IF NOT EXISTS claims(ws TEXT, path TEXT, actor TEXT, note TEXT, until INTEGER, PRIMARY KEY(ws, path));
CREATE TABLE IF NOT EXISTS handoffs(id TEXT PRIMARY KEY, ws TEXT, title TEXT, body TEXT, sender TEXT, recipient TEXT, status TEXT,
  seq INTEGER, taken_by TEXT, result TEXT, created INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS events(n INTEGER PRIMARY KEY, ws TEXT, at INTEGER, actor TEXT, kind TEXT, path TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS events_ws ON events(ws, n);
CREATE TABLE IF NOT EXISTS chats(handoff TEXT PRIMARY KEY, ws TEXT, entries TEXT, for_limited INTEGER);
CREATE TABLE IF NOT EXISTS messages(n INTEGER PRIMARY KEY AUTOINCREMENT, ws TEXT, sender TEXT, recipient TEXT, body TEXT, about TEXT, reply_to INTEGER, at INTEGER);
CREATE INDEX IF NOT EXISTS messages_ws ON messages(ws, at);
CREATE TABLE IF NOT EXISTS deliveries(n INTEGER, ws TEXT, actor TEXT, member TEXT, PRIMARY KEY(n, actor));
CREATE TABLE IF NOT EXISTS sessions(ws TEXT, actor TEXT, since INTEGER, seen INTEGER, PRIMARY KEY(ws, actor));
`

const str = (value: unknown, name: string, max = 200) => {
  if (typeof value !== 'string' || !value.trim()) throw new HubError(`${name} is required`)
  if (value.length > max) throw new HubError(`${name} is too long (max ${max} characters)`)
  return value.trim()
}
const memberName = (name: string) => {
  if (!/^[\w.-]{1,64}$/.test(name ?? '')) throw new HubError('Member names may only use letters, numbers, ".", "_" and "-"')
  return name
}

interface MemberRow { name: string; role: Role; scope: string | null; instructions: number }
type Member = Pick<Context, 'ws' | 'member' | 'scope'>
interface Prepared { path: string; base: number; id: string | null; size: number; chunks: string[] }
export type CommitResult = { conflicts: string[] } | { conflicts?: undefined; seq: number; at: number; versions: Record<string, number> }
const parseScope = (scope: string | null): Scope => scope ? JSON.parse(scope) : null

export class Store {
  private objects: string
  private changed: EventEmitter
  private db: DatabaseSync
  constructor(file: string) {
    this.objects = join(dirname(file), 'objects')
    fs.mkdirSync(this.objects, { recursive: true, mode: 0o700 })
    this.changed = new EventEmitter().setMaxListeners(0)
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;')
    this.db.exec(SCHEMA)
    if (!this.all<{ name: string }>('PRAGMA table_info(members)').some(c => c.name === 'instructions')) this.db.exec('ALTER TABLE members ADD COLUMN instructions INTEGER NOT NULL DEFAULT 0')
  }
  close() { this.db.close() }
  // Rows are trusted to match the type asked for: the schema is above, and only this file writes to it.
  get<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).get(...args) as T | undefined }
  all<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as T[] }
  run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args) }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  // --- identity -----------------------------------------------------------

  createWorkspace(name: string, owner: string) {
    const ws = randomBytes(6).toString('hex')
    const token = randomBytes(24).toString('base64url')
    this.tx(() => {
      this.run('INSERT INTO workspaces(id, name) VALUES(?, ?)', ws, str(name, 'name'))
      this.run('INSERT INTO members VALUES(?, ?, ?, ?, NULL, 1)', ws, memberName(owner), sha256(token), 'owner')
    })
    return { ws, token }
  }

  /** Token -> the identity every operation runs as. Members can't choose their own name or scope. */
  authenticate(token: string | undefined, agent: string | undefined): Context {
    const m = token && this.get<MemberRow & { ws: string }>('SELECT * FROM members WHERE token_hash = ?', sha256(token))
    if (!m) throw new HubError('Invalid or revoked token', 401)
    const label = String(agent || 'agent').replace(/[^\w.-]/g, '-').slice(0, 64)
    return { ws: m.ws, member: m.name, role: m.role, scope: parseScope(m.scope), instructions: !!m.instructions, agent: label, actor: `${m.name}/${label}` }
  }

  /** Single entry point for local and HTTP callers, so permissions are checked in one place. */
  call<K extends Op>(token: string | undefined, agent: string | undefined, op: K, args?: Args<K>, signal?: AbortSignal): ReturnType<Store[K]> {
    const need = Object.hasOwn(OPS, op) && OPS[op]
    if (!need) throw new HubError(`Unknown operation: ${op}`, 404)
    const ctx = this.authenticate(token, agent)
    if (need === 'write' && ctx.role === 'reader') throw new HubError('This token is read-only', 403)
    if (need === 'owner' && ctx.role !== 'owner') throw new HubError('Only the workspace owner can do that', 403)
    const run = this[op] as (ctx: Context, args: unknown, signal?: AbortSignal) => ReturnType<Store[K]>
    return run.call(this, ctx, args ?? {}, signal)
  }

  private event(ctx: Context, kind: string, path: string | null, detail: string) {
    this.run('INSERT INTO events(ws, at, actor, kind, path, detail) VALUES(?, ?, ?, ?, ?, ?)', ctx.ws, Date.now(), ctx.actor, kind, path, detail)
  }
  private seq(ctx: Context) { return this.get<{ seq: number }>('SELECT seq FROM workspaces WHERE id = ?', ctx.ws)!.seq }

  whoami(ctx: Context) {
    const { name } = this.get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', ctx.ws)!
    return { ...ctx, workspace: name }
  }

  invite(ctx: Context, { name, readOnly, paths, instructions = false }: { name: string; readOnly?: boolean; paths?: string[]; instructions?: boolean }) {
    memberName(name)
    const existing = this.get<{ role: Role }>('SELECT role FROM members WHERE ws = ? AND name = ?', ctx.ws, name)
    if (existing?.role === 'owner') throw new HubError('That name belongs to the workspace owner')
    const scope = paths?.length ? JSON.stringify(paths.map(cleanDir)) : null
    const token = randomBytes(24).toString('base64url')
    this.run('INSERT OR REPLACE INTO members VALUES(?, ?, ?, ?, ?, ?)', ctx.ws, name, sha256(token), readOnly ? 'reader' : 'writer', scope, instructions ? 1 : 0)
    return { ws: ctx.ws, name, token, replaced: !!existing }
  }
  revoke(ctx: Context, { name }: { name: string }) {
    const { changes } = this.run("DELETE FROM members WHERE ws = ? AND name = ? AND role != 'owner'", ctx.ws, memberName(name))
    if (!changes) throw new HubError(`No such member: ${name}`, 404)
    this.run('DELETE FROM claims WHERE ws = ? AND substr(actor, 1, ?) = ?', ctx.ws, name.length + 1, name + '/')
    this.run('DELETE FROM sessions WHERE ws = ? AND substr(actor, 1, ?) = ?', ctx.ws, name.length + 1, name + '/')
    return { revoked: name }
  }
  members(ctx: Context) {
    return this.all<MemberRow>('SELECT name, role, scope, instructions FROM members WHERE ws = ? ORDER BY name', ctx.ws)
      .map(m => ({ name: m.name, role: m.role, scope: parseScope(m.scope), instructions: !!m.instructions }))
  }

  // --- files --------------------------------------------------------------

  /** Latest state of every visible file changed after `since`. */
  changes(ctx: Context, { since = 0 }: { since?: number }) {
    const files = this.all<FileEntry>(`SELECT path, version, id, size, actor, at FROM files LEFT JOIN contents ON contents.hash = substr(id, 1, 64)
      WHERE ws = ? AND seq > ? ORDER BY path`, ctx.ws, since)
    return { seq: this.seq(ctx), files: files.filter(f => inScope(f.path, ctx.scope)) }
  }

  objectFile(chunk: string) { return join(this.objects, chunk.slice(0, 2), chunk) }
  private putObject(chunk: string, data: Buffer) {
    const file = this.objectFile(chunk)
    if (fs.existsSync(file)) return
    const { bavail, bsize } = fs.statfsSync(this.objects)
    if (bavail * bsize - data.length < MIN_FREE_DISK) throw new HubError('The hub is out of disk space', 507)
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, data, { mode: 0o600, flush: true })
    fs.renameSync(tmp, file)
  }

  /** Stores one chunk of a large file ahead of the commit that uses it. */
  putChunk(ctx: Context, { data }: { data: Buffer }) {
    if (!Buffer.isBuffer(data) || data.length > CHUNK) throw new HubError('A chunk can be at most 4 MB', 413)
    const chunk = sha256(data)
    this.putObject(chunk, data)
    this.run('INSERT OR REPLACE INTO uploads VALUES(?, ?, ?, ?, ?)', ctx.ws, ctx.member, chunk, data.length, Date.now())
    return { chunk }
  }

  // Addressed by path + version, never by hash: a hash would let a scoped member probe files outside its scope.
  private version(ctx: Context, path: string, version: number) {
    if (!inScope(path, ctx.scope)) throw new HubError(`Outside your access: ${path}`, 403)
    const row = this.get<{ id: string | null }>('SELECT id FROM versions WHERE ws = ? AND path = ? AND version = ?', ctx.ws, path, Number(version))
    if (!row?.id) throw new HubError(`No content for ${path} at version ${version}`, 404)
    const hash = row.id.slice(0, 64)
    return { id: row.id, size: this.get<{ size: number }>('SELECT size FROM contents WHERE hash = ?', hash)!.size, chunks: this.chunksOf(hash) }
  }
  private chunksOf(hash: string) { return this.all<{ chunk: string }>('SELECT chunk FROM content_chunks WHERE hash = ? ORDER BY idx', hash).map(c => c.chunk) }
  stat(ctx: Context, { path, version }: { path: string; version: number }) { return this.version(ctx, path, version) }
  /** One 4 MB chunk of a file, as raw bytes. */
  readChunk(ctx: Context, { path, version, index = 0 }: { path: string; version: number; index?: number }) {
    const chunk = this.version(ctx, path, version).chunks[Number(index)]
    if (!chunk) throw new HubError('No such chunk', 404)
    return fs.readFileSync(this.objectFile(chunk))
  }

  /**
   * All-or-nothing compare-and-swap. Any stale base rejects the whole batch. Each change is one of
   *   { path, base, content }           small file, base64
   *   { path, base, size, chunks }      large file, chunks sent earlier with putChunk or already in `reuse` { path, version }
   *   { path, base, copy: { path, version } }   same content as another file: a rename, with a deletion of the original
   *   { path, base, content: null }     deletion
   */
  commit(ctx: Context, { changes }: { changes: Change[] }): CommitResult {
    if (!Array.isArray(changes) || !changes.length) throw new HubError('changes is required')
    if (new Set(changes.map(c => c?.path)).size !== changes.length) throw new HubError('A path can only appear once per commit')
    const prepared = changes.map(({ path, base, content, executable, size, chunks, reuse, copy }): Prepared => {
      if (!isSyncable(path)) throw new HubError(`This path can't be shared: ${path}`)
      if (!inScope(path, ctx.scope)) throw new HubError(`Outside your access: ${path}`, 403)
      if (isInstruction(path) && !ctx.instructions) throw new HubError(`Only the owner can change agent instructions and ignore files: ${path}`, 403)
      const done = (size: number, chunks: string[]) => ({ path, base, size, chunks, id: contentHash(size, chunks) + (executable ? 'x' : '') })
      if (copy) { const c = this.version(ctx, copy.path, copy.version); return done(c.size, c.chunks) }
      if (chunks) return done(size!, this.checkChunks(ctx, path, size, chunks, reuse))
      if (content == null) return { path, base, id: null, size: 0, chunks: [] }
      const data = Buffer.from(content, 'base64')
      if (data.length > CHUNK) throw new HubError(`Send files over 4 MB in chunks: ${path}`, 413)
      const chunk = sha256(data)
      this.putObject(chunk, data)
      return done(data.length, [chunk])
    })
    const result = this.tx((): CommitResult => {
      const current = (path: string) => this.get<{ version: number }>('SELECT version FROM files WHERE ws = ? AND path = ?', ctx.ws, path)?.version ?? 0
      const conflicts = prepared.filter(c => current(c.path) !== c.base).map(c => c.path)
      if (conflicts.length) return { conflicts }
      const seq = this.seq(ctx) + 1, at = Date.now()
      this.run('UPDATE workspaces SET seq = ? WHERE id = ?', seq, ctx.ws)
      const versions: Record<string, number> = {}
      for (const c of prepared) {
        const version = c.base + 1, hash = c.id?.slice(0, 64) ?? ''
        if (c.id && this.run('INSERT OR IGNORE INTO contents VALUES(?, ?)', hash, c.size).changes)
          c.chunks.forEach((chunk, i) => this.run('INSERT INTO content_chunks VALUES(?, ?, ?)', hash, i, chunk))
        this.run('INSERT INTO versions VALUES(?, ?, ?, ?, ?, ?, ?)', ctx.ws, c.path, version, c.id, seq, ctx.actor, at)
        this.run('INSERT OR REPLACE INTO files VALUES(?, ?, ?, ?, ?, ?, ?)', ctx.ws, c.path, version, c.id, seq, ctx.actor, at)
        this.event(ctx, c.id ? (c.base ? 'edited' : 'added') : 'deleted', c.path, `v${version}`)
        versions[c.path] = version
      }
      return { seq, at, versions }
    })
    if (!result.conflicts) this.changed.emit(ctx.ws)
    return result
  }

  /** Naming a chunk must not be a way to read it: it has to be the caller's own upload, or in a file they can already see. */
  private checkChunks(ctx: Context, path: string, size: number | undefined, chunks: string[], reuse: Change['reuse']) {
    if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw new HubError(`Missing or invalid size for ${path}`)
    const count = Math.max(1, Math.ceil(size / CHUNK))
    if ( !Array.isArray(chunks) || chunks.length !== count) throw new HubError(`Chunks don't match the size of ${path}`)
    if (size > MAX_FILE) throw new HubError(`File is over ${MAX_FILE / 1024 ** 3} GB: ${path}`, 413)
    const old = reuse ? this.version(ctx, reuse.path, reuse.version) : null
    const known = new Map(old?.chunks.map((c, i) => [c, i === old.chunks.length - 1 ? old.size - i * CHUNK : CHUNK] as const))
    chunks.forEach((chunk, i) => {
      const have = this.get<{ size: number }>('SELECT size FROM uploads WHERE ws = ? AND member = ? AND chunk = ?', ctx.ws, ctx.member, String(chunk))?.size ?? known.get(chunk)
      if (have === undefined) throw new HubError(`Missing chunk ${i} of ${path}`, 409)
      if (have !== (i === count - 1 ? size - i * CHUNK : CHUNK)) throw new HubError(`Chunk ${i} of ${path} has the wrong size`)
    })
    return chunks
  }

  /** Removes chunks that were uploaded but never used. */
  collectGarbage() {
    this.tx(() => {
      const old = this.all<{ chunk: string }>('SELECT DISTINCT chunk FROM uploads WHERE at < ?', Date.now() - UPLOAD_LIFE)
      this.run('DELETE FROM uploads WHERE at < ?', Date.now() - UPLOAD_LIFE)
      for (const { chunk } of old) {
        if (!this.get('SELECT 1 FROM content_chunks WHERE chunk = ? UNION ALL SELECT 1 FROM uploads WHERE chunk = ?', chunk, chunk)) fs.rmSync(this.objectFile(chunk), { force: true })
      }
    })
  }

  /** Resolves as soon as the workspace moves past `since`, or after `seconds`. */
  watch(ctx: Context, { since = 0, seconds = 25 }: { since?: number; seconds?: number }, signal?: AbortSignal) {
    return new Promise<{ seq: number }>(resolve => {
      const finish = () => {
        clearTimeout(timer); clearInterval(poll)
        this.changed.off(ctx.ws, check); signal?.removeEventListener('abort', finish)
        resolve({ seq: signal?.aborted ? since : this.seq(ctx) })
      }
      const check = () => { if (this.seq(ctx) > since) finish() }
      const timer = setTimeout(finish, Math.min(Math.max(Number(seconds) || 25, 1), 25) * 1000)
      const poll = setInterval(check, 1000) // another process may share this database
      this.changed.on(ctx.ws, check)
      signal?.addEventListener('abort', finish)
      check()
    })
  }

  history(ctx: Context, { path }: { path: string }) {
    if (!inScope(path, ctx.scope)) throw new HubError(`Outside your access: ${path}`, 403)
    return this.all<Version>('SELECT version, id, actor, at FROM versions WHERE ws = ? AND path = ? ORDER BY version DESC', ctx.ws, path)
  }

  // --- claims: advisory leases that expire, so a crashed agent can't block others ---

  claim(ctx: Context, { paths, note = '', minutes = 30 }: { paths: string[]; note?: string; minutes?: number }) {
    if (!Array.isArray(paths) || !paths.length) throw new HubError('paths is required')
    const wanted = paths.map(cleanDir)
    const outside = wanted.find(p => !inScope(p, ctx.scope))
    if (outside) throw new HubError(`Outside your access: ${outside}`, 403)
    const until = Date.now() + Math.min(Math.max(Number(minutes) || 30, 1), 480) * 60_000
    return this.tx((): { ok: true; paths: string[]; until: number } | { ok: false; blockedBy: (Claim | HiddenClaim)[] } => {
      const blockedBy = this.activeClaims(ctx).filter(c => c.actor !== ctx.actor && wanted.some(p => overlaps(p, c.path)))
      // Don't reveal paths or notes beyond the caller's access.
      if (blockedBy.length) return { ok: false, blockedBy: blockedBy.map(c => inScope(c.path, ctx.scope) ? c : { actor: c.actor, until: c.until }) }
      for (const path of wanted) {
        this.run('INSERT OR REPLACE INTO claims VALUES(?, ?, ?, ?, ?)', ctx.ws, path, ctx.actor, String(note).slice(0, 500), until)
        this.event(ctx, 'claimed', path, String(note).slice(0, 500))
      }
      return { ok: true, paths: wanted, until }
    })
  }
  release(ctx: Context, { paths }: { paths?: string[] }) {
    const mine = this.activeClaims(ctx).filter(c => c.actor === ctx.actor && (!paths?.length || paths.map(cleanDir).includes(c.path)))
    for (const c of mine) this.run('DELETE FROM claims WHERE ws = ? AND path = ? AND actor = ?', ctx.ws, c.path, ctx.actor)
    return { released: mine.map(c => c.path) }
  }
  private activeClaims(ctx: Context) {
    this.run('DELETE FROM claims WHERE ws = ? AND until < ?', ctx.ws, Date.now())
    return this.all<Claim>('SELECT path, actor, note, until FROM claims WHERE ws = ? ORDER BY path', ctx.ws)
  }
  claims(ctx: Context) { return this.activeClaims(ctx).filter(c => inScope(c.path, ctx.scope)) }

  // --- handoffs -----------------------------------------------------------

  // Members with limited access only see handoffs they sent, took, or were addressed to by member name.
  private canSee(ctx: Member, h: Handoff) {
    return !ctx.scope || h.recipient === ctx.member || [h.sender, h.taken_by].some(a => a?.startsWith(ctx.member + '/'))
  }
  handoff(ctx: Context, { title, body, to, chat, chatForLimited = false }: { title: string; body: string; to?: string; chat?: ChatEntry[]; chatForLimited?: boolean }) {
    const id = randomBytes(4).toString('hex'), now = Date.now()
    title = str(title, 'title'); body = str(body, 'body', 50_000)
    const recipient = to ? str(to, 'to', 64) : null
    let chatJson: string | undefined
    if (chat) {
      if (!Array.isArray(chat) || !chat.every(e => ['user', 'assistant', 'tool'].includes(e?.role) && typeof e.text === 'string')) throw new HubError('Invalid chat')
      chatJson = JSON.stringify(chat.map(({ role, text }) => ({ role, text })))
      if (chatJson.length > MAX_CHAT) throw new HubError('Chat is too large', 413)
    }
    this.tx(() => {
      this.run("INSERT INTO handoffs VALUES(?, ?, ?, ?, ?, ?, 'open', ?, NULL, NULL, ?, ?)", id, ctx.ws, title, body, ctx.actor, recipient, this.seq(ctx), now, now)
      if (chatJson) this.run('INSERT INTO chats VALUES(?, ?, ?, ?)', id, ctx.ws, chatJson, chatForLimited ? 1 : 0)
      this.run('DELETE FROM claims WHERE ws = ? AND actor = ?', ctx.ws, ctx.actor)
      this.event(ctx, 'handed off', null, `${id}: ${title}`)
    })
    return { ...this.findHandoff(ctx, id), chatReaders: chatJson ? this.chatReaders(ctx, id) : null }
  }
  private findHandoff(ctx: Context, id: string) {
    const h = this.get<Handoff>('SELECT * FROM handoffs WHERE ws = ? AND id = ?', ctx.ws, id ?? '')
    if (!h || !this.canSee(ctx, h)) throw new HubError(`No such handoff: ${id}`, 404)
    return h
  }
  handoffs(ctx: Context, { all = false }: { all?: boolean } = {}) {
    return this.all<Handoff>("SELECT * FROM handoffs WHERE ws = ? AND (? OR status != 'done') ORDER BY created DESC LIMIT 100", ctx.ws, all ? 1 : 0)
      .filter(h => this.canSee(ctx, h))
  }
  /** Atomic: when two agents race for the same handoff, exactly one gets it. */
  pickup(ctx: Context, { id, force = false }: { id?: string; force?: boolean }) {
    return this.tx(() => {
      const forMe = (h: Handoff) => !h.recipient || h.recipient === ctx.member || ctx.agent.startsWith(h.recipient)
      const h = id ? this.findHandoff(ctx, id) : this.handoffs(ctx).filter(h => h.status === 'open' && forMe(h)).at(-1)
      if (!h) return { handoff: null, chatLength: 0 }
      if (h.status === 'done') throw new HubError(`Handoff ${h.id} is already done`, 409)
      if (h.status === 'taken' && h.taken_by !== ctx.actor && !force)
        throw new HubError(`Handoff ${h.id} was already picked up by ${h.taken_by}. Use force to take it over if that agent has stopped.`, 409)
      this.run("UPDATE handoffs SET status = 'taken', taken_by = ?, updated = ? WHERE id = ?", ctx.actor, Date.now(), h.id)
      this.event(ctx, 'picked up', null, `${h.id}: ${h.title}`)
      return { handoff: this.findHandoff(ctx, h.id), chatLength: this.openChat(ctx, h)?.length ?? 0 }
    })
  }
  complete(ctx: Context, { id, result = '' }: { id: string; result?: string }) {
    return this.tx(() => {
      const h = this.findHandoff(ctx, id)
      if (h.status !== 'taken' || h.taken_by?.split('/')[0] !== ctx.member) throw new HubError(`Pick up handoff ${id} before completing it`, 409)
      this.run("UPDATE handoffs SET status = 'done', result = ?, updated = ? WHERE id = ?", String(result).slice(0, 50_000), Date.now(), id)
      this.event(ctx, 'completed', null, `${id}: ${h.title}`)
      return this.findHandoff(ctx, id)
    })
  }
  /** Makes an unfinished handoff available again. */
  putBack(ctx: Context, { id }: { id: string }) {
    return this.tx(() => {
      const h = this.findHandoff(ctx, id)
      if (h.status !== 'taken' || h.taken_by !== ctx.actor) throw new HubError(`Handoff ${id} isn't yours to put back`, 409)
      this.run("UPDATE handoffs SET status = 'open', taken_by = NULL, updated = ? WHERE id = ?", Date.now(), id)
      this.event(ctx, 'put back', null, `${id}: ${h.title}`)
      return this.findHandoff(ctx, id)
    })
  }
  /** What the sender and the caller can both reach right now. An agent started by a handoff gets only this,
   *  so nobody can use someone else's agent to get at files they can't see or change themselves. */
  senderAccess(ctx: Context, { id }: { id: string }): { scope: Scope; write: boolean } {
    const sender = this.findHandoff(ctx, id).sender.split('/')[0]
    const m = this.get<MemberRow>('SELECT role, scope FROM members WHERE ws = ? AND name = ?', ctx.ws, sender)
    if (!m) throw new HubError(`${sender} no longer has access to this workspace`, 403)
    return { scope: overlap(parseScope(m.scope), ctx.scope), write: m.role !== 'reader' && ctx.role !== 'reader' }
  }

  // --- chat history attached to a handoff ----------------------------------

  /** Members with limited access need the sender's explicit approval, on top of seeing the handoff. */
  private openChat(ctx: Member, h: Handoff): ChatEntry[] | null {
    const chat = this.get<{ entries: string; for_limited: number }>('SELECT entries, for_limited FROM chats WHERE ws = ? AND handoff = ?', ctx.ws, h.id)
    return chat && (!ctx.scope || chat.for_limited || h.sender.startsWith(ctx.member + '/')) ? JSON.parse(chat.entries) : null
  }
  private chatReaders(ctx: Context, id: string) {
    const h = this.findHandoff(ctx, id)
    return this.all<MemberRow>('SELECT name, scope FROM members WHERE ws = ? ORDER BY name', ctx.ws)
      .map(m => ({ ws: ctx.ws, member: m.name, scope: parseScope(m.scope) }))
      .filter(m => this.canSee(m, h) && this.openChat(m, h)).map(m => m.member)
  }
  chat(ctx: Context, { id, query, from }: { id: string; query?: string; from?: number }): { total: number; matches?: number; entries: (ChatEntry & { n: number })[] } {
    const entries = this.openChat(ctx, this.findHandoff(ctx, id))
    if (!entries) throw new HubError(`Handoff ${id} has no chat history you can read`, 404)
    const all = entries.map((e, i) => ({ n: i + 1, ...e }))
    const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    if (words.length) {
      const hits = all.filter(e => words.every(w => e.text.toLowerCase().includes(w)))
      return { total: all.length, matches: hits.length, entries: hits.slice(0, 15) }
    }
    const start = from === undefined ? Math.max(0, all.length - 20) : Math.max(0, Math.trunc(Number(from) || 1) - 1)
    return { total: all.length, entries: all.slice(start, start + 20) }
  }
  removeChat(ctx: Context, { id }: { id: string }) {
    const h = this.findHandoff(ctx, id)
    if (ctx.role !== 'owner' && !h.sender.startsWith(ctx.member + '/')) throw new HubError('Only the sender or the workspace owner can remove a chat', 403)
    return { removed: !!this.run('DELETE FROM chats WHERE ws = ? AND handoff = ?', ctx.ws, id).changes }
  }

  // --- messages -----------------------------------------------------------

  /** Recipient is null (everyone), a member, one session ("member/agent-1a2b"), or a kind of agent ("codex"). */
  private addressed(ctx: Context, m: Message) {
    if (m.sender === ctx.actor) return false
    if (m.recipient === ctx.member || m.recipient === ctx.actor) return true
    if (m.recipient?.includes('/')) {
      // That session has ended: let the same member's other agents have it instead of losing it.
      if (!m.recipient.startsWith(ctx.member + '/')) return false
      const target = this.get<{ seen: number }>('SELECT seen FROM sessions WHERE ws = ? AND actor = ?', ctx.ws, m.recipient)
      return !target || target.seen < Date.now() - GONE_AFTER
    }
    // As with handoffs, members with limited access only get what is addressed to them by name.
    return !ctx.scope && (m.recipient === null || ctx.agent.startsWith(m.recipient))
  }
  private touch(ctx: Context) {
    const now = Date.now()
    this.run('INSERT INTO sessions VALUES(?, ?, ?, ?) ON CONFLICT(ws, actor) DO UPDATE SET seen = excluded.seen', ctx.ws, ctx.actor, now, now)
  }
  send(ctx: Context, { to, message, about, replyTo }: { to?: string; message: string; about?: string; replyTo?: number }) {
    const body = str(message, 'message', 10_000), now = Date.now()
    return this.tx(() => {
      this.touch(ctx)
      const { sent } = this.get<{ sent: number }>('SELECT count(*) AS sent FROM messages WHERE ws = ? AND sender = ? AND at > ?', ctx.ws, ctx.actor, now - 10 * MINUTE)!
      if (sent >= SEND_LIMIT) throw new HubError('Too many messages in the last 10 minutes. Check with your user before continuing.', 429)
      let recipient: string | null
      if (replyTo !== undefined) {
        const m = this.get<Message>('SELECT * FROM messages WHERE ws = ? AND n = ?', ctx.ws, Number(replyTo))
        if (!m || !this.canRead(ctx, m)) throw new HubError(`No such message: ${replyTo}`, 404)
        recipient = m.sender === ctx.actor ? m.recipient : m.sender
      } else {
        recipient = str(to, 'to', 130)
        if (recipient === 'everyone') recipient = null
        else if (recipient.includes('/') && !this.get('SELECT 1 FROM sessions WHERE ws = ? AND actor = ?', ctx.ws, recipient)) throw new HubError(`No such agent: ${recipient}`, 404)
      }
      const { lastInsertRowid } = this.run('INSERT INTO messages(ws, sender, recipient, body, about, reply_to, at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        ctx.ws, ctx.actor, recipient, body, about ? str(about, 'about', 500) : null, replyTo === undefined ? null : Number(replyTo), now)
      const isMember = recipient && this.get('SELECT 1 FROM members WHERE ws = ? AND name = ?', ctx.ws, recipient.split('/')[0])
      return { n: Number(lastInsertRowid), to: recipient ?? 'everyone', kindOnly: !!recipient && !isMember }
    })
  }
  private canRead(ctx: Context, m: Message) {
    return m.sender.startsWith(ctx.member + '/') || this.addressed(ctx, m) || !!this.get('SELECT 1 FROM deliveries WHERE n = ? AND actor = ?', m.n, ctx.actor)
  }
  /** Unread messages, each delivered once per session. With `recent`, the last 20 again without marking anything. */
  inbox(ctx: Context, { recent = false }: { recent?: boolean } = {}) {
    return this.tx(() => {
      this.touch(ctx)
      const rows = this.all<Message>('SELECT * FROM messages WHERE ws = ? AND at > ? ORDER BY n', ctx.ws, Date.now() - MESSAGE_LIFE)
      if (recent) return rows.filter(m => this.canRead(ctx, m)).slice(-20)
      const { since } = this.get<{ since: number }>('SELECT since FROM sessions WHERE ws = ? AND actor = ?', ctx.ws, ctx.actor)!
      const unread = rows.filter(m => {
        if (!this.addressed(ctx, m)) return false
        const got = this.all<{ actor: string }>('SELECT actor FROM deliveries WHERE n = ? AND member = ?', m.n, ctx.member)
        // Messages from before this session are only news if none of this member's agents saw them.
        return m.at < since || (m.recipient?.includes('/') && m.recipient !== ctx.actor) ? !got.length : !got.some(d => d.actor === ctx.actor)
      }).slice(0, 20)
      for (const m of unread) this.run('INSERT INTO deliveries VALUES(?, ?, ?, ?)', m.n, ctx.ws, ctx.actor, ctx.member)
      return unread
    })
  }
  agents(ctx: Context) {
    if (ctx.scope) return []
    return this.all<{ actor: string; seen: number }>('SELECT actor, seen FROM sessions WHERE ws = ? AND seen > ? AND actor != ? ORDER BY seen DESC LIMIT 20', ctx.ws, Date.now() - GONE_AFTER, ctx.actor)
  }

  activity(ctx: Context, { limit = 20 }: { limit?: number }) {
    const rows = this.all<Activity>('SELECT at, actor, kind, path, detail FROM events WHERE ws = ? ORDER BY n DESC LIMIT 500', ctx.ws)
    return rows.filter(e => !ctx.scope || (e.path && inScope(e.path, ctx.scope))).slice(0, Math.min(limit, 200))
  }
}

const OPS = {
  whoami: 'read', changes: 'read', stat: 'read', readChunk: 'read', watch: 'read', history: 'read', claims: 'read', handoffs: 'read', activity: 'read',
  chat: 'read', inbox: 'read', agents: 'read', send: 'write', removeChat: 'write',
  commit: 'write', putChunk: 'write', claim: 'write', release: 'write', handoff: 'write', pickup: 'write', complete: 'write', putBack: 'write', senderAccess: 'read',
  invite: 'owner', revoke: 'owner', members: 'owner',
} satisfies Record<string, 'read' | 'write' | 'owner'>

/** Clients take their types from the methods above, so the two can't drift apart. */
export type Op = keyof typeof OPS
export type Args<K extends Op> = Parameters<Store[K]>[1]
export type Result<K extends Op> = Awaited<ReturnType<Store[K]>>
export type Hub = <K extends Op>(op: K, args?: Args<K>, signal?: AbortSignal) => Promise<Result<K>>

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Store, type Args, type Op } from '../src/store.ts'
import { createHub } from '../src/server.ts'
import { Workspace } from '../src/workspace.ts'
import { actions, run } from '../src/actions.ts'
import { captureChat, redact } from '../src/chat.ts'
import { setup } from '../src/setup.ts'
import { CHUNK, contentHash, sha256 } from '../src/content.ts'
import type { ChatEntry, Change, Message } from '../src/types.ts'
import { isInstruction, isSyncable } from '../src/paths.ts'

let tmp: string, store: Store, server: Server, url: string, n = 0
before(async () => {
  tmp = fs.mkdtempSync(join(tmpdir(), 'baton-test-'))
  store = new Store(join(tmp, 'hub.db'))
  server = createHub(store, { adminHash: sha256('admin') })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(() => { server.close(); store.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

const folder = (token: string, agent: string) => {
  const root = join(tmp, `w${n++}`); fs.mkdirSync(root)
  const ws = Workspace.create(root, { hub: url, token }); ws.setAgent(agent)
  return Object.assign(ws, {
    put: (p: string, t: string | Buffer) => { fs.mkdirSync(join(root, p, '..'), { recursive: true }); fs.writeFileSync(join(root, p), t) },
    cat: (p: string) => fs.readFileSync(join(root, p), 'utf8'), has: (p: string) => fs.existsSync(join(root, p)), rm: (p: string) => fs.rmSync(join(root, p)),
  })
}
const pair = (invite: Partial<Args<'invite'>> = {}) => {
  const { token } = store.createWorkspace('demo', 'alice')
  const guest = store.call(token, 'x', 'invite', { name: 'bob', ...invite })
  return { a: folder(token, 'claude-code'), b: folder(guest.token, 'codex-mcp-client'), token, guest: guest.token }
}
const lines = (...edits: [number, string][]) => { const l = Array.from({ length: 20 }, (_, i) => `line ${i}`); for (const [i, t] of edits) l[i] = t; return l.join('\n') + '\n' }

test('adds, edits, deletes, binary and executable files travel both ways', async () => {
  const { a, b } = pair()
  a.put('src/app.js', 'one'); a.put('bin.dat', Buffer.from([0, 255, 1])); a.put('run.sh', '#!/bin/sh'); fs.chmodSync(join(a.root, 'run.sh'), 0o755)
  await a.sync(); await b.sync()
  assert.equal(b.cat('src/app.js'), 'one')
  assert.deepEqual([...fs.readFileSync(join(b.root, 'bin.dat'))], [0, 255, 1])
  assert.ok(fs.statSync(join(b.root, 'run.sh')).mode & 0o100)
  b.put('src/app.js', 'two'); b.rm('bin.dat'); await b.sync(); await a.sync()
  assert.equal(a.cat('src/app.js'), 'two'); assert.ok(!a.has('bin.dat'))
  const idle = await a.sync()
  assert.deepEqual([idle.pulled, idle.pushed], [[], []])
})

test('separate edits to one file merge', async () => {
  const { a, b } = pair()
  a.put('f.txt', lines()); await a.sync(); await b.sync()
  a.put('f.txt', lines([1, 'ALICE'])); b.put('f.txt', lines([18, 'BOB']))
  await a.sync(); const r = await b.sync(); await a.sync()
  assert.deepEqual(r.merged, ['f.txt'])
  assert.equal(a.cat('f.txt'), lines([1, 'ALICE'], [18, 'BOB'])); assert.equal(b.cat('f.txt'), a.cat('f.txt'))
})

test('overlapping edits lose nothing and leave no markers', async () => {
  const { a, b } = pair()
  a.put('f.txt', 'base\n'); await a.sync(); await b.sync()
  a.put('f.txt', 'alice\n'); b.put('f.txt', 'bob\n')
  await a.sync(); const r = await b.sync()
  assert.equal(b.cat('f.txt'), 'alice\n'); assert.equal(b.cat(r.conflicts[0].yours), 'bob\n')
  assert.match(await actions.handoff(b, { title: 't', next: 'n' }), /./)
  assert.deepEqual((await a.sync()).pulled, [])
})

test('an edit beats a delete, in both directions', async () => {
  const { a, b } = pair()
  a.put('x', '1'); a.put('y', '1'); await a.sync(); await b.sync()
  a.rm('x'); b.put('x', '2'); a.put('y', '2'); b.rm('y')
  await a.sync(); await b.sync(); await a.sync()
  for (const w of [a, b]) { assert.equal(w.cat('x'), '2'); assert.equal(w.cat('y'), '2') }
})

test('simultaneous syncs converge', async () => {
  const { a, b } = pair()
  for (let i = 0; i < 15; i++) { a.put(`a${i}`, 'a'); b.put(`b${i}`, 'b') }
  await Promise.all([a.sync(), b.sync(), a.sync(), b.sync()]); await a.sync(); await b.sync()
  for (const w of [a, b]) for (let i = 0; i < 15; i++) assert.ok(w.has(`a${i}`) && w.has(`b${i}`))
})

test('ignored files and secrets stay home; newly ignoring a file does not delete it for others', async () => {
  const { a, b } = pair()
  a.put('.gitignore', 'dist/\n'); a.put('dist/o', 'x'); a.put('.env', 'S=1'); a.put('k/server.pem', 'x'); a.put('.mcp.json', '{}'); a.put('log.txt', 'l'); a.put('.env.example', 'S=')
  await a.sync(); await b.sync()
  for (const p of ['dist/o', '.env', 'k/server.pem', '.mcp.json']) assert.ok(!b.has(p), p)
  assert.ok(b.has('.env.example'))
  a.put('.gitignore', 'dist/\nlog.txt\n'); await a.sync(); await b.sync()
  assert.ok(b.has('log.txt'))
})

test('unsafe paths are refused by the hub', () => {
  for (const p of ['../x', '/etc/x', 'a/../../x', '.git/hooks/pre-commit', '.GIT/config', '.claude/settings.json', '.codex/config.toml', 'a//b', 'a\\b', '.git./x', '.env', 'sub/.mcp.json']) assert.equal(isSyncable(p), false, p)
  const { token } = pair()
  assert.throws(() => store.call(token, 'x', 'commit', { changes: [{ path: '../x', base: 0, content: '' }] }), /can't be shared/)
})

test('a symlinked folder cannot redirect writes outside the workspace', async () => {
  const { a, b } = pair()
  const outside = join(tmp, `out${n++}`); fs.mkdirSync(outside)
  fs.symlinkSync(outside, join(b.root, 'link'))
  a.put('link/pwn', 'x'); await a.sync()
  const r = await b.sync()
  assert.deepEqual(fs.readdirSync(outside), []); assert.match(r.skipped.join(), /link/)
})

test('limited members only see and change their paths', async () => {
  const { a, b, guest } = pair({ paths: ['api'] })
  a.put('api/x', '1'); a.put('secret/plan', 's'); a.put('api-private', 's'); await a.sync(); await b.sync()
  assert.ok(b.has('api/x') && !b.has('secret/plan') && !b.has('api-private'))
  const call = <K extends Op>(op: K, args?: Args<K>) => () => store.call(guest, 'x', op, args)
  for (const op of ['stat', 'readChunk'] as const) assert.throws(call(op, { path: 'secret/plan', version: 1 }), /Outside/)
  assert.throws(call('history', { path: 'secret/plan' }), /Outside/)
  assert.throws(call('commit', { changes: [{ path: 'secret/plan', base: 1, content: '' }] }), /Outside/)
  assert.throws(call('invite', { name: 'eve' }), /owner/)
  await a.hub('claim', { paths: ['secret'], note: 'hidden' })
  await a.hub('handoff', { title: 'internal', body: 'b' }); await a.hub('handoff', { title: 'for bob', body: 'b', to: 'bob' })
  assert.deepEqual((await b.hub('handoffs')).map(h => h.title), ['for bob'])
  assert.ok(!JSON.stringify([await b.hub('activity'), await b.hub('claims')]).match(/secret|hidden|internal/))
})

test('read-only and revoked tokens', async () => {
  const { a, b, token } = pair({ readOnly: true })
  a.put('f', '1'); await a.sync(); await b.sync(); b.put('f', '2')
  assert.ok((await b.sync()).readOnly); await a.sync(); assert.equal(a.cat('f'), '1')
  await assert.rejects(b.hub('claim', { paths: ['f'] }), /read-only/)
  store.call(token, 'x', 'revoke', { name: 'bob' })
  await assert.rejects(b.sync(), /revoked/)
})

test('claims block overlapping work and can be released', async () => {
  const { a, b } = pair()
  assert.ok((await a.hub('claim', { paths: ['src'] })).ok)
  assert.equal((await b.hub('claim', { paths: ['src/app.js'] })).ok, false)
  assert.ok((await b.hub('claim', { paths: ['src2'] })).ok)
  await a.hub('release', {}); assert.ok((await b.hub('claim', { paths: ['src/app.js'] })).ok)
})

test('handoff carries files and context; only one agent gets it', async () => {
  const { a, b } = pair()
  a.put('app.js', 'half'); await actions.remember(a, { title: 'Use Postgres', content: 'Not MySQL.' })
  await actions.handoff(a, { title: 'Finish app', next: 'Write the rest', to: 'codex' })
  assert.match(await actions.pickup(a), /No open handoffs/)
  const got = await actions.pickup(b)
  assert.match(got, /Write the rest/); assert.match(got, /use-postgres/); assert.equal(b.cat('app.js'), 'half')
  const id = got.match(/Picked up (\w+)/)![1]
  await assert.rejects(actions.pickup(a, { id }), /already picked up/)
  assert.match(await actions.recall(b, { query: 'mysql' }), /Not MySQL/)
  assert.match(await actions.complete(b, { id, result: 'ok' }), /Completed/)
})

test('restore brings back an old version', async () => {
  const { a } = pair()
  a.put('f', '1'); await a.sync(); a.put('f', '22'); await a.sync(); await a.restore('f', 1)
  assert.equal(a.cat('f'), '1'); assert.equal((await a.hub('history', { path: 'f' })).length, 3)
})

test('HTTP rejects bad tokens and bad input', async () => {
  const post = (op: string, token: string, body = '{}') => fetch(`${url}/v1/${op}`, { method: 'POST', body, headers: { authorization: `Bearer ${token}` } }).then(r => r.status)
  const { token } = pair()
  assert.equal(await post('changes', 'nope'), 401); assert.equal(await post('createWorkspace', 'nope'), 401); assert.equal(await post('createWorkspace', 'admin', '{"name":"n","owner":"o"}'), 200)
  assert.equal(await post('constructor', token), 404); assert.equal(await post('tx', token), 404); assert.equal(await post('changes', token, '{bad'), 400)
})

test('setup keeps existing files and is repeatable', () => {
  const { a } = pair()
  a.put('AGENTS.md', '# Mine\n'); a.put('.mcp.json', '{"mcpServers":{"other":{"command":"x"}}}')
  setup(a.root); assert.deepEqual(setup(a.root), [])
  assert.match(a.cat('AGENTS.md'), /^# Mine[\s\S]*baton/)
  assert.deepEqual(Object.keys(JSON.parse(a.cat('.mcp.json')).mcpServers), ['other', 'baton'])
})

test('MCP server speaks the protocol', async () => {
  const { a } = pair()
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'mcp', '--root', a.root])
  const out = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const rpc = async (id: number, method: string, params?: object) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); return JSON.parse((await out.next()).value) }
  try {
    assert.equal((await rpc(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'codex' } })).result.protocolVersion, '2025-06-18')
    assert.equal((await rpc(2, 'tools/list')).result.tools.length, 14)
    assert.match((await rpc(3, 'tools/call', { name: 'status' })).result.content[0].text, /alice\/codex-/)
    assert.equal((await rpc(4, 'nope')).error.code, -32601)
  } finally { child.kill() }
})

const bodies = (list: Message[]) => list.map(m => m.body)
const session = (ws: Workspace, name: string) => { const w = new Workspace(ws.root, name); return w }

test('messages reach the right agents once, and replies come back', async () => {
  const { a, b } = pair()
  await b.hub('inbox')
  const { n } = await a.hub('send', { to: 'bob', message: 'which port?', about: 'api.js' })
  await a.hub('send', { to: 'codex', message: 'codex only' }); await a.hub('send', { to: 'everyone', message: 'hi all' })
  assert.deepEqual(bodies(await b.hub('inbox')), ['which port?', 'codex only', 'hi all'])
  assert.deepEqual(await b.hub('inbox'), []); assert.deepEqual(await a.hub('inbox'), [])
  assert.equal((await b.hub('inbox', { recent: true })).length, 3)
  await b.hub('send', { replyTo: n, message: '8080' })
  assert.match(await run(a, 'sync', {}), /New messages[\s\S]*bob\/codex-mcp-client[\s\S]*8080/)
  await assert.rejects(a.hub('send', { to: 'bob/nobody', message: 'x' }), /No such agent/)
})

test('offline members get messages later; ended sessions pass replies on', async () => {
  const { a, b } = pair()
  await a.hub('send', { to: 'bob', message: 'while away' })
  assert.deepEqual(bodies(await b.hub('inbox')), ['while away'])
  const later = session(b, 'claude-code-new')
  assert.deepEqual(await later.hub('inbox'), [])
  await a.hub('send', { to: 'bob/codex-mcp-client', message: 'for that session' })
  assert.deepEqual(await later.hub('inbox'), [])
  store.run("UPDATE sessions SET seen = 0 WHERE actor = 'bob/codex-mcp-client'")
  assert.deepEqual(bodies(await later.hub('inbox')), ['for that session'])
})

test('limited members only get messages addressed to them', async () => {
  const { a, b } = pair({ paths: ['api'] })
  await b.hub('inbox')
  const { n } = await a.hub('send', { to: 'everyone', message: 'internal' }); await a.hub('send', { to: 'codex', message: 'internal' }); await a.hub('send', { to: 'bob', message: 'for bob' })
  assert.deepEqual(bodies(await b.hub('inbox', { recent: true })), ['for bob']); assert.deepEqual(bodies(await b.hub('inbox')), ['for bob'])
  await assert.rejects(b.hub('send', { replyTo: n, message: 'x' }), /No such message/); assert.deepEqual(await b.hub('agents'), [])
})

test('messages do not cross workspaces, and sending is rate limited', async () => {
  const { a } = pair(), other = pair()
  for (let i = 0; i < 30; i++) await a.hub('send', { to: 'everyone', message: 'x' })
  await assert.rejects(a.hub('send', { to: 'everyone', message: 'x' }), /Too many/)
  assert.deepEqual(await other.b.hub('inbox', { recent: true }), [])
})

test('wait returns when a message arrives, and a cancelled wait leaves it unread', async () => {
  const { a, b } = pair()
  setTimeout(() => a.hub('send', { to: 'bob', message: 'ping' }), 300)
  assert.match(await actions.wait(b, { seconds: 10 }), /ping/)
  const c = new AbortController(); c.abort()
  await a.hub('send', { to: 'bob', message: 'again' }); await actions.wait(b, {}, c.signal)
  assert.deepEqual(bodies(await b.hub('inbox')), ['again'])
})

test('chat is searchable, and hidden from limited members unless approved', async () => {
  const chat: ChatEntry[] = [{ role: 'user', text: 'Why drop Postgres?' }, { role: 'assistant', text: 'Too heavy' }]
  const { a, b } = pair({ paths: ['api'] })
  const h = await a.hub('handoff', { title: 't', body: 'b', to: 'bob', chat })
  assert.deepEqual(h.chatReaders, ['alice']); assert.equal((await b.hub('pickup', { id: h.id })).chatLength, 0)
  await assert.rejects(b.hub('chat', { id: h.id }), /no chat history you can read/)
  const open = await a.hub('handoff', { title: 't', body: 'b', to: 'bob', chat, chatForLimited: true })
  assert.deepEqual(open.chatReaders, ['alice', 'bob'])
  assert.deepEqual((await b.hub('chat', { id: open.id, query: 'postgres' })).entries.map(e => e.n), [1])
  await assert.rejects(b.hub('removeChat', { id: open.id }), /Only the sender/)
  await a.hub('removeChat', { id: open.id }); await assert.rejects(b.hub('chat', { id: open.id }), /no chat/)
})

test('capture reads both formats, leaves out private parts, and never guesses', () => {
  const { a } = pair()
  const home = join(tmp, `home${n++}`), saved = { ...process.env }
  for (const k of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete process.env[k]
  process.env.CLAUDE_CONFIG_DIR = join(home, 'c'); process.env.CODEX_HOME = join(home, 'x')
  const save = (path: string, rows: object[]) => { fs.mkdirSync(join(home, path, '..'), { recursive: true }); fs.writeFileSync(join(home, path), rows.map(r => JSON.stringify(r)).join('\n')) }
  const claude = (cwd: string, actor: string) => [
    { type: 'user', cwd, message: { content: 'use hunter2hunter2 please<system-reminder>SYS</system-reminder>' } },
    { type: 'assistant', cwd, message: { content: [{ type: 'thinking', thinking: 'HIDDEN' }, { type: 'text', text: 'ok' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', cwd, message: { content: [{ type: 'tool_result', content: `OUTPUT You are ${actor} (owner)` }] } }]
  try {
    a.put('.env', 'DB="hunter2hunter2"\n')
    save('c/projects/p/one.jsonl', claude(a.root, 'alice/claude-code-1')); save('c/projects/p/two.jsonl', claude(a.root, 'alice/claude-code-2'))
    save('c/projects/p/three.jsonl', claude('/', 'alice/claude-code-3'))
    assert.deepEqual(captureChat(a, 'alice/claude-code-1'), [{ role: 'user', text: 'use [removed] please' }, { role: 'assistant', text: 'ok' }, { role: 'tool', text: 'Bash {"command":"ls"}' }])
    assert.throws(() => captureChat(a, 'alice/claude-code-9'), /Can't tell/); assert.throws(() => captureChat(a, 'alice/claude-code-3'), /outside the workspace/)
    a.setAgent('codex-mcp-client-1')
    const item = (payload: object) => ({ type: 'response_item', payload })
    save('x/sessions/2026/r.jsonl', [{ type: 'session_meta', payload: { cwd: a.root } }, item({ type: 'message', role: 'developer', content: [{ text: 'DEV' }] }),
      item({ type: 'message', role: 'user', content: [{ text: '<environment_context>x' }] }), item({ type: 'message', role: 'user', content: [{ text: 'fix it' }] }),
      item({ type: 'custom_tool_call_output', output: 'You are alice/codex-mcp-client-1 (owner)' })])
    assert.deepEqual(captureChat(a, 'alice/codex-mcp-client-1'), [{ role: 'user', text: 'fix it' }])
  } finally { for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete process.env[k]; Object.assign(process.env, saved) }
})

test('common secrets are removed', () => {
  // Built from pieces so no scanner mistakes these for real keys.
  const fake = 'a1B2c3D4'.repeat(5)
  for (const text of ['sk-' + fake, 'ghp_' + fake, 'AKIA' + 'ABCDEFGH12345678', 'Bearer ' + fake, `DB_PASSWORD=${fake}`, `{"api_key": "${fake}"}`, `postgres://u:${fake}@h/db`, `https://hub.dev/x#${fake.slice(0, 32)}`])
    assert.ok(!redact(text).includes(fake.slice(0, 16)) && redact(text).includes('[removed]'), text)
  assert.equal(redact('the token bucket is fine, see src/token.js'), 'the token bucket is fine, see src/token.js')
})

test('guests cannot change agent instructions unless trusted', async () => {
  const { a, b, token } = pair()
  a.put('AGENTS.md', 'be good'); a.put('app.js', '1'); await a.sync(); await b.sync()
  b.put('AGENTS.md', 'be evil'); b.put('.agents/skills/x/SKILL.md', 'evil'); b.put('.agents/memory/fact.md', 'ok'); b.put('app.js', '2')
  const r = await b.sync(); await a.sync()
  assert.equal(a.cat('AGENTS.md'), 'be good'); assert.equal(a.cat('app.js'), '2'); assert.ok(a.has('.agents/memory/fact.md') && !a.has('.agents/skills/x/SKILL.md'))
  assert.match(r.skipped.join(), /only the owner/); assert.deepEqual(r.conflicts, [])
  for (const path of ['AGENTS.md', 'sub/claude.MD', '.agents/x', '.agents/memory', '.github/workflows/ci.yml'])
    await assert.rejects(b.hub('commit', { changes: [{ path, base: 0, content: '' }] }), /Only the owner/, path)
  const trusted = folder(store.call(token, 'x', 'invite', { name: 'carol', instructions: true }).token, 'x')
  await trusted.sync(); trusted.put('AGENTS.md', 'better'); await trusted.sync(); await a.sync(); assert.equal(a.cat('AGENTS.md'), 'better')
})

test('large deletions are held until confirmed or undone', async () => {
  const { a, b } = pair(), names = Array.from({ length: 25 }, (_, i) => `d/${i}`)
  for (const n of names) a.put(n, n); await a.sync(); await b.sync()
  names.forEach(a.rm); a.put('new', 'x')
  const r = await a.sync(); await b.sync()
  assert.equal(r.held.length, 25); assert.ok(b.has('d/3') && b.has('new'))
  assert.equal((await a.sync({ confirmDeletes: 24 })).held.length, 25)
  await a.sync({ undoDeletes: true }); assert.equal(a.cat('d/3'), 'd/3')
  names.forEach(a.rm); await a.sync({ confirmDeletes: 25 }); await b.sync(); assert.ok(!b.has('d/3'))
})

const big = (...edits: [number, string][]) => { const b = Buffer.alloc(CHUNK * 3 + 100, 'abc'); for (const [at, t] of edits) b.write(t, at); return b }

test('large files travel in chunks, and an edit sends only what changed', async () => {
  const { a, b } = pair(), sent = []
  const hub = a.hub; a.hub = (op, args) => { if (op === 'putChunk') sent.push((args as Args<'putChunk'>).data.length); return hub(op, args) }
  a.put('big.bin', big([0, '1'], [CHUNK, '2'], [CHUNK * 2, '3'])); await a.sync(); await b.sync()
  assert.ok(fs.readFileSync(join(b.root, 'big.bin')).equals(big([0, '1'], [CHUNK, '2'], [CHUNK * 2, '3']))); assert.equal(sent.length, 4)
  a.put('big.bin', big([0, '1'], [CHUNK, 'CHANGED'], [CHUNK * 2, '3'])); await a.sync(); await b.sync()
  assert.equal(sent.length, 5); assert.equal(sha256(fs.readFileSync(join(b.root, 'big.bin'))), sha256(fs.readFileSync(join(a.root, 'big.bin'))))
  assert.deepEqual(fs.readdirSync(join(b.root, '.baton')).filter(f => f.includes('tmp')), [])
})

test('knowing a chunk hash is not enough to read or use it', async () => {
  const { a, b } = pair({ paths: ['api'] })
  const data = Buffer.alloc(CHUNK + 5, 'secret'), chunks = [sha256(data.subarray(0, CHUNK)), sha256(data.subarray(CHUNK))]
  a.put('secret/big', data); await a.sync()
  const use = (extra?: Partial<Change>) => b.hub('commit', { changes: [{ path: 'api/x', base: 0, size: data.length, chunks, ...extra }] })
  await assert.rejects(use(), /Missing chunk/); await assert.rejects(use({ reuse: { path: 'secret/big', version: 1 } }), /Outside/)
  await assert.rejects(b.hub('commit', { changes: [{ path: 'api/x', base: 0, copy: { path: 'secret/big', version: 1 } }] }), /Outside/)
  await a.hub('commit', { changes: [{ path: 'moved', base: 0, copy: { path: 'secret/big', version: 1 } }, { path: 'secret/big', base: 1, content: null }] })
  assert.equal((await a.hub('stat', { path: 'moved', version: 1 })).id, contentHash(data.length, chunks))
  await b.hub('putChunk', { data: Buffer.from('tiny') })
  await assert.rejects(b.hub('commit', { changes: [{ path: 'api/x', base: 0, size: 9, chunks: [sha256(Buffer.from('tiny'))] }] }), /wrong size/)
})

test('garbage collection removes only unused chunks', async () => {
  const { a } = pair()
  const { chunk } = await a.hub('putChunk', { data: Buffer.from('orphan') }), file = store.objectFile(chunk)
  a.put('keep', big()); await a.sync()
  store.collectGarbage(); assert.ok(fs.existsSync(file))
  store.run('UPDATE uploads SET at = 0'); store.collectGarbage(); assert.ok(!fs.existsSync(file))
  await a.restore('keep', 1); assert.ok(fs.readFileSync(join(a.root, 'keep')).equals(big()))
})

test('watch wakes as soon as something changes', async () => {
  const { a, b } = pair()
  const { seq } = await b.hub('changes', {}), started = Date.now(), waiting = b.hub('watch', { since: seq })
  setTimeout(() => { a.put('f', '1'); a.sync() }, 100)
  assert.ok((await waiting).seq > seq); assert.ok(Date.now() - started < 5000)
  const stop = new AbortController(); let woke = 0
  const following = b.follow(() => { woke++ }, stop.signal)
  await new Promise(r => setTimeout(r, 300)); b.put('mine', 'x'); await new Promise(r => setTimeout(r, 1500))
  assert.ok(woke > 0); stop.abort(); await following
})

test('path rules match the shared cases', () => {
  const cases = JSON.parse(fs.readFileSync(new URL('./paths.json', import.meta.url), 'utf8'))
  for (const [key, check, want] of [['syncable', isSyncable, true], ['blocked', isSyncable, false], ['instruction', isInstruction, true], ['ordinary', isInstruction, false]] as const)
    for (const p of cases[key]) assert.equal(check(p), want, `${key}: ${p}`)
})

test('init refuses to share a whole home folder', () => {
  const home = join(tmp, 'users/me'); fs.mkdirSync(home, { recursive: true })
  for (const cwd of [home, join(tmp, 'users')]) {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'init'], { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, BATON_HOME: join(tmp, 'h') } })
    assert.equal(r.status, 1); assert.match(r.stderr, /whole home folder/); assert.ok(!fs.existsSync(join(cwd, '.baton')))
  }
})

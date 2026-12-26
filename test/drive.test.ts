// Runs against a real mount, so it needs macOS and `npm run build:drive`.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CHUNK, sha256 } from '../src/content.ts'
import type { Args, Store } from '../src/store.ts'
import { errorMessage } from '../src/types.ts'

const built = fs.existsSync(fileURLToPath(new URL('../drive/target/release/baton-drive', import.meta.url)))
const skip = process.platform !== 'darwin' ? 'macOS only' : !built && 'run npm run build:drive first'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
let tmp: string, store: Store, server: ChildProcess, port: number, mounts: typeof import('../src/mount.ts'), Workspace: typeof import('../src/workspace.ts').Workspace, n = 0

before(async () => {
  if (skip) return
  tmp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'baton-drive-')))
  process.env.BATON_HOME = join(tmp, 'home')
  const { Store } = await import('../src/store.ts'); ({ Workspace } = await import('../src/workspace.ts')); mounts = await import('../src/mount.ts')
  store = new Store(join(tmp, 'hub', 'hub.db'))
  await start(0)
})
// The hub needs its own process: reading a mounted file blocks this one until the hub has answered.
const start = async (p: number) => {
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'serve', '--port', String(p)], { env: { ...process.env, BATON_HOME: join(tmp, 'hub') } })
  server.stderr!.pipe(process.stderr)
  for await (const line of server.stdout!) { port = Number(String(line).match(/127\.0\.0\.1:(\d+)/)![1]); break }
}
const stop = () => new Promise(r => { server.on('exit', r); server.kill() })
after(async () => {
  if (skip) return
  for (const d of mounts.listDrives()) await mounts.unmount(d).catch(e => console.error(errorMessage(e)))
  await stop(); store.close(); fs.rmSync(tmp, { recursive: true, force: true })
})

async function eventually<T>(check: () => T | false | Promise<T | false>, what?: string, ms = 15000) {
  for (const end = Date.now() + ms; ;) {
    try { const v = await check(); if (v !== false) return v } catch (e) { if (Date.now() > end) throw e }
    assert.ok(Date.now() < end, `timed out: ${what ?? check}`)
    await sleep(100)
  }
}
/** A mounted drive for bob next to an ordinary synced folder for alice. */
async function pair(invite: Partial<Args<'invite'>> = {}, seed: Record<string, string | Buffer> = {}) {
  const url = `http://127.0.0.1:${port}`, id = n++
  const { token } = store.createWorkspace(`demo ${id}`, 'alice'), guest = store.call(token, 'x', 'invite', { name: 'bob', instructions: true, ...invite })
  const root = join(tmp, `folder${id}`); fs.mkdirSync(root)
  const ws = Workspace.create(root, { hub: url, token })
  const files = (dir: string) => ({ put: (p: string, t: string | Buffer) => { fs.mkdirSync(join(dir, p, '..'), { recursive: true }); fs.writeFileSync(join(dir, p), t) }, cat: (p: string) => fs.readFileSync(join(dir, p), 'utf8'), has: (p: string) => fs.existsSync(join(dir, p)), at: (p: string) => join(dir, p) })
  const a = Object.assign(ws, files(root))
  for (const [p, t] of Object.entries(seed)) a.put(p, t)
  await a.sync()
  const config = { hub: url, token: guest.token }, at = join(tmp, `drive${id}`)
  const { stateDir } = await mounts.mount(config, at)
  const status = () => mounts.readStatus(stateDir)!
  const synced = () => eventually(async () => { await sleep(400); const s = status(); return s.state === 'synced' && s }, 'drive synced')
  const d = { ...files(at), dir: at, stateDir, config, status, synced, pid: () => status().pid,
    pull: async () => { await synced(); return a.sync() }, unmount: () => mounts.unmount(mounts.findDrive(at)) }
  return { a, d, token }
}
const opts = { skip, concurrency: true }

test('mounted drive', opts, async t => {
  await Promise.all([
    t.test('reads, writes, renames and deletes in both directions', async () => {
      const { a, d } = await pair({}, { 'src/app.js': 'one', 'run.sh': '#!/bin/sh\necho hi', 'old/deep/x': 'x' })
      assert.equal(d.cat('src/app.js'), 'one'); assert.deepEqual(fs.readdirSync(d.dir).sort(), ['old', 'run.sh', 'src'])
      d.put('src/app.js', 'two'); d.put('new/file.txt', 'n'); fs.chmodSync(d.at('run.sh'), 0o755); fs.renameSync(d.at('old'), d.at('moved')); fs.appendFileSync(d.at('src/app.js'), '+')
      assert.equal(d.cat('src/app.js'), 'two+'); assert.equal(d.cat('moved/deep/x'), 'x'); assert.ok(!d.has('old'))
      await d.pull()
      assert.equal(a.cat('src/app.js'), 'two+'); assert.equal(a.cat('new/file.txt'), 'n'); assert.equal(a.cat('moved/deep/x'), 'x'); assert.ok(!a.has('old/deep/x'))
      assert.ok(fs.statSync(a.at('run.sh')).mode & 0o100); assert.equal(execFileSync(d.at('run.sh')).toString(), 'hi\n')
      a.put('src/app.js', 'three!'); a.put('hello', 'h'); fs.rmSync(a.at('new/file.txt')); await a.sync()
      await eventually(() => d.cat('src/app.js') === 'three!' && d.cat('hello') === 'h' && !d.has('new/file.txt'), 'remote edits appear')
      fs.rmSync(d.at('moved'), { recursive: true }); assert.ok(!d.has('moved')); await d.pull(); assert.ok(!a.has('moved/deep/x'))
    }),

    t.test('changes from elsewhere show up quickly', async () => {
      const { a, d } = await pair({}, { f: '1' })
      d.cat('f'); await sleep(500)
      const times = []
      for (let i = 0; i < 5; i++) { a.put('f', `value ${i} ${'x'.repeat(i)}`); await a.sync(); const s = Date.now(); await eventually(() => d.cat('f').startsWith(`value ${i}`)); times.push(Date.now() - s) }
      t.diagnostic(`remote change visible after ${times.join(', ')} ms`)
      assert.ok(Math.max(...times) < 5000, String(times))
    }),

    t.test('large files: partial reads, and edits send only changed chunks', async () => {
      const { a, d } = await pair()
      const data = Buffer.alloc(CHUNK * 6 + 123); for (let i = 0; i < data.length; i += 4) data.writeUInt32LE(i, i & ~3 && i <= data.length - 4 ? i : 0)
      fs.writeFileSync(a.at('big'), data); await a.sync()
      await eventually(() => d.has('big'))
      const fd = fs.openSync(d.at('big'), 'r'), part = Buffer.alloc(10); fs.readSync(fd, part, 0, 10, CHUNK * 4 + 7); fs.closeSync(fd)
      assert.ok(part.equals(data.subarray(CHUNK * 4 + 7, CHUNK * 4 + 17)))
      const cached = fs.readdirSync(join(d.stateDir, 'cache'), { recursive: true }).filter(f => f.includes('/')).length
      assert.ok(cached < 7, `only some chunks downloaded, got ${cached}`)
      const before = store.all<{ c: number }>('SELECT count(*) AS c FROM uploads')[0].c
      const w = fs.openSync(d.at('big'), 'r+'); fs.writeSync(w, 'EDIT', CHUNK * 2); fs.closeSync(w); data.write('EDIT', CHUNK * 2)
      await d.pull(); assert.equal(sha256(fs.readFileSync(a.at('big'))), sha256(data)); assert.equal(sha256(fs.readFileSync(d.at('big'))), sha256(data))
      assert.ok(store.all<{ c: number }>('SELECT count(*) AS c FROM uploads')[0].c - before <= 2)
    }),

    t.test('private and generated files stay on this machine', async () => {
      const { a, d } = await pair()
      d.put('.env', 'S=1'); d.put('node_modules/p/i.js', 'x'); d.put('ok', '1'); fs.mkdirSync(d.at('empty'))
      fs.symlinkSync('ok', d.at('link')); assert.equal(d.cat('link'), '1')
      await d.pull()
      assert.deepEqual(fs.readdirSync(a.root).sort(), ['.baton', 'ok']); assert.ok(d.has('.env') && d.has('node_modules/p/i.js') && d.has('empty'))
    }),

    t.test('git works on the drive', async () => {
      const { a, d } = await pair({}, { 'a.txt': 'a\n' })
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: d.dir, stdio: 'pipe' }).toString()
      git('init', '-q'); git('add', '.'); git('commit', '-qm', 'one'); d.put('a.txt', 'b\n'); git('commit', '-qam', 'two'); git('checkout', '-q', 'HEAD~1')
      assert.equal(d.cat('a.txt'), 'a\n'); assert.equal(git('status', '--porcelain'), ''); git('fsck'); await d.pull(); assert.ok(!a.has('.git'))
    }),

    t.test('edits in two places merge, or keep both', async () => {
      const text = (...e: [number, string][]) => { const l = Array.from({ length: 20 }, (_, i) => `line ${i}`); for (const [i, t] of e) l[i] = t; return l.join('\n') + '\n' }
      const { a, d } = await pair({}, { m: text(), c: 'base\n' })
      a.put('m', text([1, 'ALICE'])); a.put('c', 'alice\n'); d.put('m', text([18, 'BOB'])); d.put('c', 'bob\n')
      await a.sync() // lands while the drive's edits are still waiting
      await eventually(() => d.cat('m') === text([1, 'ALICE'], [18, 'BOB']) && d.cat('c') === 'alice\n', 'merged')
      const copy = fs.readdirSync(d.dir).find(f => f.startsWith('c.baton-conflict-'))!; assert.equal(d.cat(copy), 'bob\n')
      await d.pull(); assert.equal(a.cat('m'), d.cat('m')); assert.match(d.status().problems[0].problem, /two places/)
    }),

    t.test('large deletions wait, and can be undone or confirmed', async () => {
      const names = Array.from({ length: 30 }, (_, i) => `d/${i}`), { a, d } = await pair({}, Object.fromEntries(names.map(f => [f, f])))
      const wipe = async () => { fs.rmSync(d.at('d'), { recursive: true }); await eventually(() => d.status().held.length === 30, 'held') }
      await wipe(); await a.sync(); assert.ok(a.has('d/3'))
      mounts.askDrive(d.stateDir, { undoDeletes: true }); await eventually(() => d.cat('d/3') === 'd/3')
      fs.renameSync(d.at('d'), d.at('e')); await d.pull(); assert.ok(a.has('e/3') && !a.has('d/3')) // a rename is not a deletion
      fs.rmSync(d.at('e'), { recursive: true }); await eventually(() => d.status().held.length === 30)
      mounts.askDrive(d.stateDir, { confirmDeletes: 30 }); await d.pull(); assert.ok(!a.has('e/3'))
    }),

    t.test('members cannot write what the hub would refuse', async () => {
      const { d } = await pair({ instructions: false, paths: ['api'] }, { 'api/x': '1', 'api/AGENTS.md': 'good', secret: 's' })
      assert.deepEqual(fs.readdirSync(d.dir), ['api'])
      for (const p of ['api/AGENTS.md', 'outside']) assert.throws(() => d.put(p, 'evil'), /EACCES/)
      assert.throws(() => fs.rmSync(d.at('api/AGENTS.md')), /EACCES/); assert.throws(() => fs.renameSync(d.at('api/x'), d.at('x')), /EACCES/)
      d.put('api/x', '2'); await d.synced()
      const r = await pair({ readOnly: true }, { f: '1' }); assert.throws(() => r.d.put('f', '2'), /EACCES/); assert.equal(r.d.cat('f'), '1')
    }),

    t.test('unsent work survives a crash', async () => {
      const { a, d } = await pair({}, { keep: 'k', gone: 'g', from: 'f' })
      d.put('new.txt', 'precious'); d.put('keep', 'edited'); fs.rmSync(d.at('gone')); fs.renameSync(d.at('from'), d.at('to')); await sleep(50)
      const pid = d.pid(); process.kill(pid, 'SIGKILL'); await eventually(() => !mounts.isRunning({ pid }))
      await eventually(() => !execFileSync('/sbin/mount').includes(d.dir), 'the dead drive is unmounted'); await mounts.mount(d.config, d.dir)
      assert.equal(d.cat('new.txt'), 'precious'); assert.equal(d.cat('to'), 'f'); assert.ok(!d.has('gone'))
      await d.pull(); assert.equal(a.cat('new.txt'), 'precious'); assert.equal(a.cat('keep'), 'edited'); assert.ok(!a.has('gone') && a.cat('to') === 'f')
    }),

    t.test('many files at once, and random edits, end up identical', async () => {
      const { a, d } = await pair(), want: Record<string, string> = {}
      let seed = 7; const rnd = (k: number) => (seed = seed * 48271 % 2147483647) % k
      for (let i = 0; i < 400; i++) {
        const p = `t/${rnd(6)}/${rnd(40)}`, names = Object.keys(want), some = names[rnd(names.length || 1)]
        const op = rnd(10)
        if (op < 6 || !some) { d.put(p, want[p] = `v${i}`.repeat(rnd(300) + 1)) }
        else if (op < 8 && some !== p) { fs.mkdirSync(d.at(p + '/..'), { recursive: true }); fs.renameSync(d.at(some), d.at(p)); want[p] = want[some]; delete want[some] }
        else { fs.rmSync(d.at(some)); delete want[some] }
        if (i % 100 === 50) await sleep(1200)
      }
      for (const [p, t] of Object.entries(want)) assert.equal(d.cat(p), t, p)
      await sleep(2500); if (d.status().held.length) mounts.askDrive(d.stateDir, { confirmDeletes: d.status().held.length })
      await d.pull()
      const got = Object.fromEntries(fs.readdirSync(a.root, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && !e.parentPath.includes('.baton')).map(e => { const p = join(e.parentPath, e.name).slice(a.root.length + 1); return [p, a.cat(p)] }))
      assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort())
      for (const p in want) assert.ok(got[p] === want[p], p)
    }),
  ])

  await t.test('keeps working while the hub is down, then catches up', async () => {
    const { a, d } = await pair({}, { f: '1' }); d.cat('f'); const same = port
    await stop(); d.put('f', 'offline edit'); d.put('g', 'new'); assert.equal(d.cat('f'), 'offline edit')
    await eventually(() => d.status().state === 'offline'); await start(same)
    await d.pull(); assert.equal(a.cat('f'), 'offline edit'); assert.equal(a.cat('g'), 'new')
    const open = fs.openSync(d.at('f'), 'r'); await assert.rejects(d.unmount(), /Couldn't unmount/); fs.closeSync(open)
    await d.unmount(); assert.deepEqual(fs.readdirSync(d.dir), [])
  })
})

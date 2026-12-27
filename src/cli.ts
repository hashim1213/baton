#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import * as fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { basename, relative, resolve } from 'node:path'
import { homedir, userInfo } from 'node:os'
import { parseArgs } from 'node:util'
import { sha256 } from './content.ts'
import { Store } from './store.ts'
import { Workspace, createWorkspace, findRoot, localHubFile, post, type Config } from './workspace.ts'
import { actions, run, describeSync, type ActionArgs } from './actions.ts'
import { createHub } from './server.ts'
import { serveMcp } from './mcp.ts'
import { setup } from './setup.ts'
import { runAgent } from './run.ts'
import { findDrive, listDrives, mount, runDrive, unmount } from './mount.ts'
import { errorMessage } from './types.ts'

const HELP = `baton: a shared workspace that any agent can pick up

Set up
  baton init [--name N] [--hub URL]     Share this folder (local hub by default; a remote hub needs BATON_ADMIN_TOKEN)
  baton invite NAME [--paths a,b] [--read-only] [--instructions] [--url URL]
                                        --instructions lets them change AGENTS.md, skills, .gitignore and similar
  baton join INVITE [folder]            Join from another machine or company
  baton members | revoke NAME
  baton serve [--port 7777] [--host 127.0.0.1]

Mounted drive (macOS): files download when opened, and changes sync by themselves
  baton mount [INVITE] [folder]         Without an invite, mounts the workspace you are in
  baton mounts                          Drives, and anything not shared yet
  baton unmount [folder]

Work
  baton status | sync | watch
  baton sync --confirm-deletes N | --undo-deletes    Settle a large deletion that was held
  baton handoff TITLE --next "..." [--done "..."] [--notes "..."] [--to NAME]
                [--with-chat] [--chat-for-limited]   Attach this Claude Code or Codex conversation
  baton chat ID [WORDS...] [--from N]   Read a handoff's conversation
  baton unshare ID                      Remove it
  baton pickup [ID] [--force]
  baton complete ID --result "..."
  baton run claude|codex                Wait for handoffs, start that agent on each, and send back the result
                                        For other people's, you approve the task, then what it changed
                [--trust NAME,NAME]     Whose handoffs skip both questions (yours always do)
                [--review]              Review the changes for everyone's, including yours
                [--bring node_modules]  Local files the agent needs that aren't shared
                [--minutes 30] [--max 10] [--model NAME] [--once]
  baton claim PATH... [--note "..."] [--minutes 30]
  baton release [PATH...]
  baton remember TITLE --content "..."
  baton recall [WORDS...]
  baton skill [NAME]
  baton send NAME|everyone "MESSAGE" [--about PATH]   or: baton send --reply-to N "MESSAGE"
  baton inbox [--recent]
  baton wait [--seconds 45]
  baton log PATH                        Versions of a file
  baton restore PATH VERSION            Bring back an old version`

const string = { type: 'string' } as const, boolean = { type: 'boolean' } as const
const { values: o, positionals: [cmd, ...rest] } = parseArgs({
  allowPositionals: true,
  options: { name: string, hub: string, url: string, paths: string, 'read-only': boolean, port: string, host: string, next: string, done: string, notes: string,
    to: string, force: boolean, result: string, note: string, minutes: string, content: string, root: string, 'with-chat': boolean, instructions: boolean, 'confirm-deletes': string, 'undo-deletes': boolean, 'chat-for-limited': boolean, from: string, about: string, 'reply-to': string, recent: boolean, seconds: string, trust: string, bring: string, model: string, max: string, once: boolean, review: boolean, help: { type: 'boolean', short: 'h' } },
})
const open = () => new Workspace(o.root ?? findRoot())
const number = (value: string | undefined) => value ? Number(value) : undefined
const need = <T>(value: T | undefined | null | '' | 0, what: string): T => { if (!value) throw new Error(`Missing ${what}. See: baton --help`); return value }
const memberName = () => userInfo().username.replace(/[^\w.-]/g, '-')
const cleanUrl = (url: string | URL) => {
  const u = new URL(url)
  if (!/^https?:$/.test(u.protocol)) throw new Error('The hub URL must start with http:// or https://')
  if (u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) console.error('Warning: this hub uses plain http, so the token and files travel unencrypted.')
  return u.origin + u.pathname.replace(/\/+$/, '')
}
const readInvite = (text: string): Config => {
  const url = new URL(text), token = url.hash.slice(1)
  if (!token) throw new Error('That invite has no token. Quote it in your shell: "https://...#..."')
  url.hash = ''
  return { hub: cleanUrl(url), token }
}
const report = (did: string[]) => { for (const line of did) console.log(`  ${line}`) }

/** Commands that are the same as an agent's tools. The arguments are checked before the workspace is opened. */
const act = async <K extends keyof typeof actions>(name: K, args: ActionArgs<K>) => console.log(await run(open(), name, args))

const commands: Record<string, () => unknown> = {
  async init() {
    const root = process.cwd()
    if (fs.existsSync('.baton/config.json')) throw new Error('This folder is already a workspace')
    if (!relative(fs.realpathSync(homedir()), fs.realpathSync(root)).replace(/\.\.(\/|$)/g, '')) throw new Error('This would share your whole home folder. Go to a project folder first.')
    const name = o.name ?? basename(root), owner = memberName()
    let hub = 'local', created: { token: string }
    if (o.hub) {
      hub = cleanUrl(o.hub)
      created = await createWorkspace(hub, need(process.env.BATON_ADMIN_TOKEN, 'BATON_ADMIN_TOKEN'), name, owner)
    } else {
      const store = new Store(localHubFile())
      created = store.createWorkspace(name, owner)
      store.close()
    }
    const ws = Workspace.create(root, { hub, token: created.token })
    console.log(`Workspace "${name}" is ready.`)
    report(setup(ws.root))
    console.log(describeSync(await ws.sync()))
  },

  async join() {
    const { hub, token } = readInvite(need(rest[0], 'invite'))
    const me = await post(hub, token, 'whoami')
    const root = resolve(rest[1] ?? (me.workspace.replace(/[^\w.-]/g, '-').replace(/^\.+/, '') || 'workspace'))
    if (fs.existsSync(resolve(root, '.baton/config.json'))) throw new Error(`${root} is already a workspace`)
    fs.mkdirSync(root, { recursive: true })
    const ws = Workspace.create(root, { hub, token })
    const pulled = await ws.sync()
    console.log(`Joined "${me.workspace}" as ${me.member} in ${root}\n${describeSync(pulled)}`)
    report(setup(ws.root))
  },

  async mount() {
    const invited = /^https?:/.test(rest[0] ?? ''), config: Config = invited ? readInvite(rest[0]) : open().config
    if (config.drive) throw new Error('This folder is already a mounted drive')
    const name = invited ? null : (await open().hub('whoami')).workspace
    const at = rest[invited ? 1 : 0] ?? resolve(homedir(), 'Baton', (name ?? (await post(config.hub, config.token, 'whoami')).workspace).replace(/[^\w.-]/g, '-').replace(/^\.+/, '') || 'drive')
    const { mountpoint, stateDir, me } = await mount(config, at)
    const ws = Workspace.create(mountpoint, { hub: config.hub, token: config.token, drive: stateDir })
    console.log(`"${me.workspace}" is mounted at ${mountpoint}`)
    if (me.role !== 'reader') report(setup(ws.root))
  },
  async mounts() {
    const drives = listDrives()
    if (!drives.length) console.log('No drives.')
    for (const d of drives) {
      console.log(`${d.mountpoint}\t${d.state}${d.unsaved.length ? `, ${d.unsaved.length} not shared yet` : ''}`)
      if (d.error) console.log(`  ${d.error}`)
      if (d.held.length) console.log(`  ${d.held.length} deletions are waiting for you. In that folder: baton sync --confirm-deletes ${d.held.length}, or baton sync --undo-deletes`)
      for (const p of d.problems) console.log(`  ${p.path}: ${p.problem}`)
    }
  },
  async unmount() {
    const left = await unmount(findDrive(rest[0] ?? '.'))
    console.log(`Unmounted.${left?.unsaved.length ? ` ${left.unsaved.length} changes were not shared yet. They're kept on this machine and go out the next time you mount it.` : ''}`)
  },
  'run-drive': runDrive,

  async invite() {
    const ws = open()
    const url = cleanUrl(o.url ?? (ws.config.hub === 'local' ? 'http://127.0.0.1:7777' : ws.config.hub))
    const paths = o.paths?.split(',').map(p => p.trim()).filter(Boolean)
    if (paths && !paths.length) throw new Error('--paths is empty') // never silently widen to full access
    const { name, token, replaced } = await ws.hub('invite', { name: need(rest[0], 'name'), paths, readOnly: o['read-only'], instructions: o.instructions })
    console.log(`${replaced ? `${name}'s old invite no longer works. New one` : `Invite for ${name}`} (${o['read-only'] ? 'read' : 'read and write'}, ${paths ? paths.join(', ') : 'everything'}):\n\n  baton join "${url}#${token}"\n\nIt contains their access token, so send it privately.`)
    if (ws.config.hub === 'local' && !o.url) console.log('It only works on this machine, while `baton serve` is running. For others, pass --url with an address they can reach.')
  },
  async members() { for (const m of await open().hub('members')) console.log(`${m.name}\t${m.role}\t${m.scope?.join(', ') ?? 'everything'}${m.instructions ? '\tcan change instructions' : ''}`) },
  async revoke() { await open().hub('revoke', { name: need(rest[0], 'name') }); console.log(`${rest[0]} no longer has access. Files they already synced stay on their machine.`) },

  async serve() {
    // A server can be given only the hash, so reading its settings doesn't reveal the token.
    const givenHash = process.env.BATON_ADMIN_TOKEN_SHA256
    if (givenHash && !/^[0-9a-f]{64}$/.test(givenHash)) throw new Error('BATON_ADMIN_TOKEN_SHA256 must be 64 lowercase hex characters')
    const adminToken = process.env.BATON_ADMIN_TOKEN || randomBytes(24).toString('base64url')
    const port = Number(o.port ?? process.env.PORT ?? 7777), host = o.host ?? '127.0.0.1'
    const store = new Store(localHubFile()), server = createHub(store, { adminHash: givenHash ?? sha256(adminToken) })
    store.collectGarbage()
    setInterval(() => store.collectGarbage(), 3600_000)
    server.on('error', error => { console.error(error.message); process.exit(1) })
    server.listen(port, host, () => {
      console.log(`Hub running at http://${host}:${(server.address() as AddressInfo).port} (data in ${localHubFile()})`)
      if (!process.env.BATON_ADMIN_TOKEN && !givenHash) console.log(`Admin token for creating workspaces remotely, valid for this run: ${adminToken}`)
    })
  },
  async mcp() { serveMcp(open()) },

  async watch() {
    const ws = open()
    if (ws.config.drive) throw new Error('A mounted drive already syncs by itself')
    let running = false, again = false, last = ''
    const sync = async () => {
      if (running) { again = true; return }
      running = true
      try {
        const text = describeSync(await ws.sync())
        if (text !== last && text !== 'Already up to date.') console.log(`${new Date().toLocaleTimeString()} ${text}`)
        last = text
      } catch (error) { if (errorMessage(error) !== last) console.error(last = errorMessage(error)) }
      running = false
      if (again) { again = false; sync() }
    }
    console.log('Keeping this folder in sync. Ctrl-C to stop.')
    await sync()
    await ws.follow(sync)
  },

  async run() {
    const list = (text?: string) => text?.split(',').map(s => s.trim()).filter(Boolean)
    await runAgent(open(), need(rest[0], 'agent (claude or codex)'), { trust: list(o.trust), review: o.review, bring: list(o.bring), model: o.model, minutes: number(o.minutes), max: number(o.max), once: o.once })
  },

  async unshare() {
    const { removed } = await open().hub('removeChat', { id: need(rest[0], 'handoff id') })
    console.log(removed ? 'Chat history removed. Anything already read may have been copied.' : 'That handoff has no chat history.')
  },

  async log() { for (const v of await open().hub('history', { path: need(rest[0], 'path') })) console.log(`v${v.version}\t${new Date(v.at).toLocaleString()}\t${v.actor}${v.id ? '' : '\tdeleted'}`) },
  async restore() {
    const version = Number(need(rest[1], 'version').replace(/^v/, ''))
    console.log(describeSync(await open().restore(need(rest[0], 'path'), version)))
  },

  status: () => act('status', {}),
  sync: () => act('sync', { confirm_deletes: number(o['confirm-deletes']), undo_deletes: o['undo-deletes'] }),
  handoff: () => act('handoff', { title: need(rest.join(' '), 'title'), done: o.done, next: need(o.next, '--next'), notes: o.notes, to: o.to,
    include_chat: o['with-chat'], chat_for_limited_members: o['chat-for-limited'] }),
  pickup: () => act('pickup', { id: rest[0], force: o.force }),
  complete: () => act('complete', { id: need(rest[0], 'handoff id'), result: need(o.result, '--result') }),
  claim: () => act('claim', { paths: need(rest.length && rest, 'path'), note: o.note, minutes: number(o.minutes) }),
  release: () => act('release', { paths: rest }),
  remember: () => act('remember', { title: need(rest.join(' '), 'title'), content: need(o.content, '--content') }),
  recall: () => act('recall', { query: rest.join(' ') }),
  skill: () => act('skill', { name: rest[0] }),
  chat: () => act('chat_history', { id: need(rest[0], 'handoff id'), query: rest.slice(1).join(' '), from: number(o.from) }),
  send: () => act('send', o['reply-to']
    ? { reply_to: Number(o['reply-to']), message: need(rest.join(' '), 'message'), about: o.about }
    : { to: need(rest[0], 'recipient'), message: need(rest.slice(1).join(' '), 'message'), about: o.about }),
  inbox: () => act('inbox', { recent: o.recent }),
  wait: () => act('wait', { seconds: number(o.seconds) }),
}

try {
  if (!cmd || o.help || cmd === 'help') console.log(HELP)
  else if (Object.hasOwn(commands, cmd)) await commands[cmd]()
  else throw new Error(`Unknown command: ${cmd}. See: baton --help`)
} catch (error) { console.error(errorMessage(error)); process.exitCode = 1 }

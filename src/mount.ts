// Starts, stops and lists mounted drives. The drive itself is the Rust program in drive/.
import { spawn, execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHub } from './server.ts'
import { sha256 } from './content.ts'
import { Store } from './store.ts'
import { connect, localHubFile, type Config } from './workspace.ts'
import { errorCode } from './types.ts'

/** Written by the drive (drive/src/sync.rs). */
export interface DriveStatus {
  pid: number; name: string; mountpoint: string; state: string; error: string | null
  unsaved: string[]; held: string[]; problems: { path: string; problem: string }[]; unmountFailures: string[]
}
export type Drive = DriveStatus & { dir: string }
/** Passed to the background process, which hands all but `program` to the drive. */
interface Settings { program: string; hub: string; token: string; agent: string; name: string; mountpoint: string; stateDir: string }

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const drivesDir = () => join(dirname(localHubFile()), 'drives')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const helper = () => {
  const found = [process.env.BATON_DRIVE, here('../drive/target/release/baton-drive')].find(f => f && fs.existsSync(f))
  if (!found) throw new Error('The drive program is not built yet. Install Rust, then run: npm run build:drive')
  return found
}
export const readStatus = (dir: string): DriveStatus | null => { try { return JSON.parse(fs.readFileSync(join(dir, 'status.json'), 'utf8')) } catch { return null } }
export const isRunning = (status: { pid: number } | null) => { try { return !!status && process.kill(status.pid, 0) } catch (e) { return errorCode(e) === 'EPERM' } }

export function listDrives(): Drive[] {
  if (!fs.existsSync(drivesDir())) return []
  return fs.readdirSync(drivesDir()).map(d => join(drivesDir(), d)).flatMap(dir => {
    const status = readStatus(dir)
    return status ? [{ dir, ...status, state: isRunning(status) ? status.state : 'not mounted' }] : []
  })
}
export function findDrive(at: string) {
  const path = resolve(at), found = listDrives().find(d => d.mountpoint === path) ?? (at === '.' ? listDrives().find(d => path.startsWith(d.mountpoint + '/')) : undefined)
  if (!found) throw new Error(`No baton drive at ${path}. See: baton mounts`)
  return found
}
export const askDrive = (dir: string, request: { confirmDeletes?: number; undoDeletes?: boolean }) => {
  const tmp = join(dir, `control.${process.pid}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(request)); fs.renameSync(tmp, join(dir, 'control.json'))
}

export async function mount({ hub, token }: Config, at: string) {
  if (process.platform !== 'darwin') throw new Error('Mounting works on macOS only for now. Use `baton watch` to keep a folder in sync.')
  const program = helper(), me = await connect({ hub, token }, 'drive')('whoami')
  fs.mkdirSync(at, { recursive: true })
  const mountpoint = fs.realpathSync(at)
  if (fs.readdirSync(mountpoint).length) throw new Error(`${mountpoint} must be an empty folder`)
  // One per member and workspace: this is where unsent changes wait, so mounting again has to find it.
  const stateDir = join(drivesDir(), sha256(`${hub}\n${me.ws}\n${me.member}`).slice(0, 16)), old = readStatus(stateDir)
  if (old && isRunning(old)) throw new Error(`Already mounted at ${old.mountpoint}`)
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  fs.rmSync(join(stateDir, 'status.json'), { force: true })

  const log = fs.openSync(join(stateDir, 'drive.log'), 'w', 0o600)
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', here('./cli.ts'), 'run-drive'], { detached: true, stdio: ['pipe', log, log], cwd: '/' })
  const settings: Settings = { program, hub, token, agent: 'drive', name: me.workspace, mountpoint, stateDir }
  child.stdin!.end(JSON.stringify(settings))
  let exited = false
  child.on('exit', () => { exited = true })
  for (let i = 0; i < 300 && !readStatus(stateDir); i++) {
    if (exited) throw new Error(fs.readFileSync(join(stateDir, 'drive.log'), 'utf8').trim() || 'The drive stopped unexpectedly')
    await sleep(100)
  }
  if (!readStatus(stateDir)) { child.kill(); throw new Error(`The drive didn't start. See ${join(stateDir, 'drive.log')}`) }
  child.unref()
  return { mountpoint, stateDir, me }
}

/** The background process: runs the drive, plus a private hub server when the workspace is local. */
export async function runDrive() {
  const { program, ...settings } = JSON.parse(fs.readFileSync(0, 'utf8')) as Settings
  if (settings.hub === 'local') {
    const server = createHub(new Store(localHubFile()))
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    settings.hub = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const child = spawn(program, { stdio: ['pipe', 'inherit', 'inherit'] })
  child.stdin!.end(JSON.stringify(settings))
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => child.kill(signal))
  child.on('error', error => { console.error(error.message); process.exit(1) })
  child.on('exit', code => {
    // A drive that died without unmounting would leave every program touching the folder stuck.
    if (code !== 0) { try { execFileSync('/sbin/umount', ['-f', settings.mountpoint], { stdio: 'pipe' }) } catch {} }
    process.exit(code ?? 1)
  })
}

export async function unmount(drive: Drive): Promise<DriveStatus> {
  if (!isRunning(drive)) {
    try { execFileSync('/sbin/umount', ['-f', drive.mountpoint], { stdio: 'pipe' }) } catch {}
    return drive
  }
  fs.rmSync(join(drive.dir, 'control.json'), { force: true })
  const failures = drive.unmountFailures.length
  process.kill(drive.pid, 'SIGTERM')
  for (let i = 0; i < 700; i++) {
    const now = readStatus(drive.dir) ?? drive
    if (!isRunning(now)) return now
    if (now.unmountFailures.length > failures) throw new Error(`Couldn't unmount: ${now.unmountFailures.at(-1)}\nClose programs using the drive, and leave the folder in your terminal, then try again.`)
    await sleep(100)
  }
  throw new Error('The drive is still sending changes. Check: baton mounts')
}

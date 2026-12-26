// Shapes shared across the hub and its clients.

export type Role = 'owner' | 'writer' | 'reader'
/** null = the whole workspace; otherwise a list of files and folders. */
export type Scope = string[] | null

export interface Access { role: Role; scope: Scope; instructions: boolean }
/** Who an operation runs as. Built from the token by the hub, never taken from the caller. */
export interface Context extends Access { ws: string; member: string; agent: string; actor: string }

export interface FileEntry { path: string; version: number; id: string | null; size: number | null; actor: string; at: number }
export interface Version { version: number; id: string | null; actor: string; at: number }

/** One file in a commit. See Store.commit for the combinations that make sense. */
export interface Change {
  path: string
  base: number
  content?: string | null
  executable?: boolean
  size?: number
  chunks?: string[]
  reuse?: { path: string; version: number }
  copy?: { path: string; version: number }
}

export interface Claim { path: string; actor: string; note: string; until: number }
/** What someone sees of a claim outside their access. */
export interface HiddenClaim { path?: undefined; actor: string; until: number }

export interface ChatEntry { role: 'user' | 'assistant' | 'tool'; text: string }
export interface Handoff {
  id: string; ws: string; title: string; body: string; sender: string; recipient: string | null
  status: 'open' | 'taken' | 'done'; seq: number; taken_by: string | null; result: string | null; created: number; updated: number
}
export interface Message { n: number; ws: string; sender: string; recipient: string | null; body: string; about: string | null; reply_to: number | null; at: number }
export interface Activity { at: number; actor: string; kind: string; path: string | null; detail: string }

export interface SyncReport {
  pulled: string[]; pushed: string[]; merged: string[]; skipped: string[]; held: string[]
  conflicts: { path: string; yours: string; theirs: string }[]
  readOnly: boolean
}

/** Node's file and process errors carry a code; `catch` can't promise that. */
export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code
export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

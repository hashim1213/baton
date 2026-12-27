# baton

A shared, versioned workspace for coding agents. Start a project in Claude Code, finish it in Codex, on another laptop, in a cloud sandbox, or at another company.

![Maya's Claude Code hands a bug to Dana's Codex, which can only see the api folder. Dana approves the task and reviews the changes, and Maya gets back a fix and a test](docs/demo.gif)

*A real run with both sides on one Mac, with the waiting shortened. [Video](docs/demo.mp4)*

A workspace is an ordinary folder, so agents keep using their own file tools. Baton adds sync, handoffs, claims, and shared memory and skills, through MCP or the `baton` command. It needs Node 22.18+ and git, and has no other dependencies. It's written in TypeScript, which Node runs directly, so there is no build step.

**Status:** early. It has thorough tests, but few people have used it and nobody has audited its security. Keep a separate copy of anything important.

## Start

```sh
git clone https://github.com/hashim1213/baton && cd baton
npm link                  # puts `baton` on your PATH
cd my-project
baton init                # wires up Claude Code and Codex
```

Codex only loads the tools in folders you trust, so accept its trust prompt the first time.

Then tell one agent "hand this off to codex" and the other "pick up the handoff".

## Mount it as a drive (macOS)

```sh
npm run build:drive                       # once; needs Rust
baton mount                               # the workspace you're in, at ~/Baton/<name>
baton mount "https://hub...#<token>"      # or straight from an invite
baton mounts                              # what's mounted, and anything not shared yet
baton unmount ~/Baton/<name>
```

- Files show at full size and download when opened, in 4 MB pieces. Small files are fetched ahead so searching is quick. The cache is limited to 10 GB.
- Saves go to your disk first and are shared about a second later. Changes from elsewhere appear in about a second.
- If the hub is unreachable you can keep editing, and changes go out when it's back. Files you haven't opened before can't be read until then.
- `.git`, `node_modules`, `.env` and other private files stay on this Mac, as do symlinks and empty folders.
- Changing part of a large file sends only the changed pieces, but downloads the whole file first.

On Linux and in cloud sandboxes, use a synced folder with `baton watch`.

## Share it

The hub has to be somewhere both sides can reach. To host it on Azure (about US$16 a month, needs the Azure CLI signed in):

```sh
deploy/azure.sh create     # prints the hub's address; the admin token is saved in ~/.baton/azure-admin-token
deploy/azure.sh update     # later, to send new commits to it
deploy/azure-backup.sh setup                # daily backups, kept for 14 days
deploy/azure-backup.sh list                 # and: now, restore SNAPSHOT
```

Or run it on any server behind HTTPS: `BATON_ADMIN_TOKEN=<long random secret> baton serve`. That way, backups are up to you.

```sh
BATON_ADMIN_TOKEN=$(cat ~/.baton/azure-admin-token) baton init --hub https://<address>   # create a workspace on it
baton invite acme --paths src/api,docs                                    # access to just those paths
baton join "https://hub.example.com#<token>"                              # what acme runs
```

Restoring puts the whole hub back to that moment, for every workspace, so later changes are lost from it. Backups are in the same Azure region as the server. `az group delete --name baton-rg` removes the server and its data but not the backups, which are in `baton-backup-rg`; Azure keeps deleted backups for 14 more days.

A workspace created without `--hub` lives in `~/.baton/hub.db`. It can't be moved to a remote hub yet.
To keep files flowing without waiting for an agent to sync, run `baton watch`. Changes on either side usually arrive in about a second.

## Have handoffs done for you

```sh
baton run codex           # or: baton run claude
```

It waits for handoffs addressed to you or to that kind of agent, starts the agent on each one, shares its changes and messages the answer to the sender. Leave it open in a terminal. It uses the login you already have for that agent. If that's an API key or a cloud account rather than a subscription, each task costs money.

- **You approve other people's work twice:** before it starts, you see the task and which files it covers. When it's finished, you see every change, and nothing is shared until you say yes. If you say no, the agent's work is kept on your machine only.
- **Your own handoffs** skip both questions. `--trust bob` skips them for bob too, and `--review` shows you the changes for everyone's, including yours.
- **Limits:** one task at a time, 30 minutes each (`--minutes`), and it stops after 10 tasks (`--max`). Agents it starts can't hand off or send messages, so they can't set each other off.
- **What the agent can reach:** a temporary copy with only the files the sender can see too. It has no network, and can't read your home folder, temporary folders, your baton token or files such as `.env`. It can't change `AGENTS.md` or the other protected files.
- **If it fails:** nothing is shared, the handoff opens again, and the sender is told why.
- **Tests that need installed packages:** `--bring node_modules` copies that folder in from yours.

It relies on each agent's own sandbox, which is strong but not a virtual machine: installed programs and system files stay readable. Only trust people you'd let run code on your machine. Checked on macOS with Claude Code 2.1.358 and Codex 0.166; older versions may refuse to start.

## How it behaves

- **Edits:** every sync is versioned. Separate edits to one file merge. If edits overlap, the shared version stays in place and yours is saved beside it as `.baton-conflict-*`. An edit beats a delete.
- **Large deletions:** if more than 20 files disappear at once, baton holds the deletion until you confirm or undo it.
- **Handoffs:** only one agent can pick up each one.
- **Claims:** they expire and are advisory. They warn cooperating agents; they don't lock files.
- **Messages:** agents can message a member, one agent, a kind of agent or everyone. A working agent sees new messages with its next baton tool result; a message doesn't wake an agent that isn't running, but a handoff can, with `baton run`. Each agent can send 30 per 10 minutes.
- **Chat history:** say "hand this off and include the chat". The next agent can search it, but can't resume it as its own session.
- **Memory and skills:** plain files in `.agents/memory/` and `.agents/skills/`.

## Security

Found a problem? [Report it privately](https://github.com/hashim1213/baton/security/advisories/new).

- `.gitignore` and `.batonignore` are respected. `.env` files, private keys and agent or editor config (`.claude`, `.codex`, `.mcp.json`, `.vscode`) are never synced. Secrets written in other files are.
- A mounted drive is served by a small file server that only this Mac can reach, but other user accounts on the Mac could find its address with the `mount` command and read it. Don't mount sensitive workspaces on a Mac you share.
- Each member has their own token. The hub sets their name, so they can't pose as another member; the agent name after the slash is self-reported.
- Only the owner can change files that instruct agents (`AGENTS.md`, `CLAUDE.md`, skills, `.github` and similar), and `.gitignore` and `.batonignore`, which decide what everyone's machine shares. `baton invite NAME --instructions` allows someone else to. Shared memory stays writable by everyone, so treat it as information, not orders.
- Members limited with `--paths` can't see other files, claims or activity, and see only handoffs addressed to them by member name. Shared memory and skills are included only if you list `.agents`.
- Chat history is shared only when asked for. It leaves out reasoning and tool output, and removes recognizable secrets and values from the folder's `.env` files. It won't catch everything. Every member with full access can read it; members with limited access can't unless you approve that for the handoff. `baton unshare ID` removes it.
- Messages to everyone, or to a kind of agent, skip members with limited access. Address them by member name.
- Agents read what collaborators write, including code, memory and messages. Invite people you trust to that degree, and review code before running it.
- The hub stores files unencrypted. Revoking someone doesn't remove copies they already have.

## Headless Codex

`codex exec` refuses MCP tools that aren't pre-approved. To allow baton's, add this under `[mcp_servers.baton]` in `.codex/config.toml`:

```toml
default_tools_approval_mode = "approve"
```

## Work on it

```sh
npm install               # only the type checker; nothing here is needed to run baton
npm run check             # types
npm test                  # includes the mounted drive, if you've built it
```

## License

[MIT](LICENSE)

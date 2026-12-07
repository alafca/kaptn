# kaptn

A desktop app for running several coding agents at once. kaptn runs the agents' own CLIs (Claude
Code, Codex, opencode and others), unchanged, in real terminals side by side, and adds what they lack
when you run a crew of them: what needs you at a glance, panes that survive a reboot, several
accounts per agent, and the Captain, an agent that runs the others for you.

kaptn never reads or copies the agents' credentials: each agent signs in itself.

![Claude Code, Codex and opencode working side by side in kaptn: two need you (a folder to trust), then all three work and finish](docs/agents.gif)

> Status: early, and used daily by one person. Windows is where it's used and tested; the macOS and
> Linux builds are untested. Bug reports and ideas are welcome in
> [Issues](https://github.com/alafca/kaptn/issues).

## What it does

- **Agents side by side.** Workspaces (one per project folder), tabs and split panes, for any mix of
  agents and shells. Built in: Claude Code, Codex, opencode, Gemini CLI, GitHub Copilot CLI, Cursor
  Agent, Amp and Antigravity CLI. Any other CLI is one small TOML file in [`agents/`](agents).
- **Shows what needs you.** Each pane shows whether its agent is working, waiting for you or done,
  and you get a notification when one needs you. Home shows it across every workspace.
- **Panes that survive.** Closing the window or rebooting keeps your panes. Agents come back in their
  own conversations, and shells in their folders. Conversations lists past ones to search and resume.
- **The Captain.** A chat with an agent (Claude Code, Codex or opencode) that runs kaptn for you: it
  finds out what's going on, starts agents in panes and hands them the work, and tells you when they
  finish. Its crew is listed beside the chat, and it asks before anything risky.
- **Several accounts per agent**, each with its own usage and limit bars. When an account hits its
  limit, the conversation can go on in another account, offered or by itself.
- **Agents driving agents.** The `kaptn pane` CLI, plus a skill installed into each agent, lets one
  agent start another, hand it work, wait for it and read its answer, e.g. "get a review of this
  from Codex". See [skill/SKILL.md](skill/SKILL.md).
- **Notepads.** One for Home, one for the Captain and one per workspace. Agents read and add to them
  with `kaptn note`.
- **Keyboard first.** A command palette (Ctrl+Shift+P) and shortcuts for panes, tabs and
  workspaces. Light and dark themes.

## Install

Download the installer for your platform from the
[Releases](https://github.com/alafca/kaptn/releases) page. The installers aren't code-signed yet, so
Windows SmartScreen and macOS Gatekeeper will warn before the first run.

The Windows installer is per user (no admin rights) and puts the `kaptn` command on your PATH.
Install the agents' CLIs yourself; kaptn finds them on your PATH.

## kaptn dev

The installers are the public edition. A second edition, kaptn dev, adds the features that aren't
polished yet. It installs beside the public one, with its own data folder:

- **Worktree per task.** A pane works in its own git worktree, so agents don't edit over each other.
  Merge it back or drop it when the pane closes.
- **Review.** A Changes pane shows what an agent changed. Comment on lines and the comments go back
  to the agent. Edit or undo hunks yourself, then commit, push and open a pull request (through
  `gh`). A Files pane browses and edits the folder.
- **Flows.** Teams of agents drawn as a graph: steps with their own agent, account and model,
  checkpoints, review loops, and runs that survive a restart. See [docs/FLOWS.md](docs/FLOWS.md).
- **Phone remote.** Pair a phone through [Tailscale](https://tailscale.com) to follow and answer
  your agents, with push notifications.
- Issues from GitHub, watches for the Captain, Memory (the agents' instruction files) and agent
  options.

![Reviewing Claude Code's change in its Changes pane: a comment on a line goes back to it, the folder is locked while it works, and the diff updates with its fix](docs/review.gif)

Build it from source with `node release.mjs --dev`.

## Build from source

You need [Rust](https://rustup.rs) (stable), [Node.js](https://nodejs.org) 24 and
[pnpm](https://pnpm.io) 11, plus [Tauri's prerequisites](https://v2.tauri.app/start/prerequisites/)
for your platform.

```sh
cd app && pnpm install && cd ..
node release.mjs        # the installer, in target/release/bundle/ (--dev: kaptn dev)
```

For development:

```sh
cd app && pnpm tauri dev   # a development window, with its own state (never the installed kaptn's)
node check.mjs             # lint, types, unit tests, daemon smoke tests; add --e2e for the UI test
```

## How it works

A Rust daemon owns the panes (PTYs and their screens), the layout, accounts and settings, so closing
the window never stops an agent. The window (Tauri, React, xterm.js) is a view of it over a local
WebSocket. Where everything lives: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Security

- The daemon listens on `127.0.0.1` only. Windows and the `kaptn` CLI authenticate with a token kept
  in kaptn's state folder.
- Agent credentials stay in each agent's own config folder. kaptn starts the agent with that folder
  and never opens the credential files.
- In kaptn dev, the phone remote is off until you turn it on. You pair each device with a one-time
  code; it's reached through Tailscale's `serve`, never opened on your network.

## License

[Apache 2.0](LICENSE)

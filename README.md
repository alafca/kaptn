# kaptn

A desktop harness for coding agents. kaptn runs the agents' own CLIs (Claude Code, Codex, opencode
and others), unchanged, in real terminals side by side, and adds what they lack when you run several
at once: a worktree per task, a review step, accounts, orchestration, and a phone remote.

kaptn never reads or copies the agents' credentials: each agent signs in itself.

![Claude Code, Codex and opencode working side by side in kaptn: two need you (a folder to trust), then all three work and finish](docs/agents.gif)

> Status: early, and used daily by one person. Windows is where it's used and tested; the macOS and
> Linux builds are untested.

## What it does

- **Agents side by side.** Panes, tabs and workspaces (one per project folder) for any mix of agents
  and shells. Built in: Claude Code, Codex, opencode, Gemini CLI, GitHub Copilot CLI, Cursor Agent,
  Amp and Antigravity CLI; any other CLI is one small TOML file in [`agents/`](agents).
- **Shows what needs you.** Each pane shows whether its agent is working, waiting for you or done.
  You get a notification when one needs you.
- **Panes that survive.** Closing the window or rebooting keeps your panes. Agents come back in their
  own conversations, and shells come back in their folders. Past conversations can be searched and
  resumed.
- **Worktree per task.** A pane can work in its own git worktree, so agents don't edit over each
  other. Merge it back or drop it when the pane closes.
- **Review.** A Changes pane shows what an agent changed since it started, or since an earlier commit
  you pick. Comment on lines and the comments go back to the agent. Edit or undo hunks yourself,
  then commit, push and open a pull request (through `gh`). A Files pane browses and edits the
  folder.
- **Several accounts per agent**, each with its own usage and limit bars.
- **Flows.** Teams of agents drawn as a graph: steps with their own agent, account and model,
  checkpoints, review loops, and runs that survive a restart. See [docs/FLOWS.md](docs/FLOWS.md).
- **Agents driving agents.** The `kaptn pane` CLI, plus a skill installed into each agent, lets one
  agent start another, hand it work, wait for it and read its answer, e.g. "get a review of this
  from Codex". See [skill/SKILL.md](skill/SKILL.md).
- **Phone remote.** Pair a phone through [Tailscale](https://tailscale.com) to follow and answer
  your agents, with push notifications.

![Reviewing Claude Code's change in its Changes pane: a comment on a line goes back to it, the folder is locked while it works, and the diff updates with its fix](docs/review.gif)

## Install

Download the installer for your platform from the
[Releases](https://github.com/alafca/kaptn/releases) page. The installers aren't code-signed yet, so
Windows SmartScreen and macOS Gatekeeper will warn before the first run.

The Windows installer is per user (no admin rights) and puts the `kaptn` command on your PATH.
Install the agents' CLIs yourself; kaptn finds them on your PATH.

## Build from source

You need [Rust](https://rustup.rs) (stable), [Node.js](https://nodejs.org) 24 and
[pnpm](https://pnpm.io) 11, plus [Tauri's prerequisites](https://v2.tauri.app/start/prerequisites/)
for your platform.

```sh
cd app && pnpm install && cd ..
node release.mjs        # the installer, in target/release/bundle/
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
- The phone remote is off until you turn it on. You pair each device with a one-time code; it's
  reached through Tailscale's `serve`, never opened on your network.
- Agent credentials stay in each agent's own config folder. kaptn starts the agent with that folder
  and never opens the credential files.

## License

[Apache 2.0](LICENSE)

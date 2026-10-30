# kaptn architecture

Where things live and the rules that keep them tidy. The *why* and the roadmap are in [PLAN.md](PLAN.md).

## Shape

```
app (Tauri window, React + xterm.js)  ──WebSocket──  kaptn daemon (Rust)  ──PTY──  shells and agents
```

The **daemon** owns everything that must outlive a window: the panes (PTY children and their screens),
the layout, accounts and settings. Windows are views of it. Closing the app keeps the panes running, and
two windows show the same thing. Control messages are JSON text. Terminal bytes are binary frames:
a u32 LE pane id, then the bytes.

## Where things live

| Path | What |
|------|------|
| `agents/*.toml` | Everything that differs between agents: command, sign-in, account env var, state source, usage source, settings files, how to resume a conversation or start one with a prompt, the questions it asks before starting, the approvals it asks for mid-turn, its own background turns, how kaptn learns its conversation, its own env vars, what the usage view says about its limits, what undo / redo type (`[keys]`), and how a flow node's model, effort and read-only access are given to it (`model`, `effort`, `[read_only]`). Parsed once. Built into the daemon. |
| `kaptn/src/main.rs` | The commands (`daemon`, `ensure`, `notify`, `statusline`, `pane`, `flow`; none: open the window), the state dir, and `BUILD` (which build this is) |
| `kaptn/src/protocol.rs`, `app/src/protocol.ts` | The protocol, typed on both sides: requests (`Req`), replies and events (`Msg`), pane states |
| `kaptn/src/engine.rs` | The daemon's state (`St`) and `dispatch`, which answers every request whoever sends it; spawning panes |
| `kaptn/src/server.rs` | Transport only: the WebSocket for windows (plus streaming terminal bytes), `/cli` over HTTP for `kaptn pane` and `kaptn notify`, the token check |
| `kaptn/src/lifecycle.rs` | Starting the daemon (`kaptn daemon`), finding or starting it (`kaptn ensure`, which says when it runs another build: `stale`), restarting it after an update, opening the window (`kaptn`) |
| `release.mjs`, `app/src-tauri/windows/hooks.nsh`, `.github/workflows/release.yml` | The installer: `kaptn` built and stamped, bundled beside the app, the NSIS hooks that put it on PATH; the same on CI for macOS and Linux |
| `kaptn/src/flow.rs`, `runner.rs`, `flows/*.toml`, `docs/FLOWS.md` | Flows: the format, its checker and the run rules as pure functions over an event log (flow.rs); running them with panes, typed results, restarts (runner.rs); the built-in templates; the format reference |
| `app/src/Runs.tsx` | The flow runs view: each run's graph live, checkpoints, a node opens its pane |
| `app/src/FlowEditor.tsx`, `FlowInspector.tsx`, `flowModel.ts` | The flow factory: where flows are made, in place of the tabs (its draft in the layout's `factory`), the flow drawn with React Flow and edited as JSON of its TOML (pure edits in flowModel.ts), checked and saved through the daemon |
| `app/src/FlowPane.tsx` | The orchestrator: a view in the layout (not a pane) that shows a saved flow read-only and runs it; the picker a new one starts from |
| `kaptn/fake-agent.mjs`, `kaptn/flows.mjs` | A scripted fake agent, and the flows tested end to end on it (in `check.mjs`) |
| `eval/` | M6's evaluation: real past tasks with hidden tests, one agent vs a flow (`node eval/run.mjs <task> <single\|flow>`) |
| `kaptn/src/wake.rs` | A helper's news (finished, needs the user, ended) typed into the agent that started it, once that agent is idle |
| `kaptn/src/roles.rs`, `worktrees.rs` | Flow nodes' roles of the user's own; worktrees for nodes that edit at the same time, merged back with git plumbing (never the user's index or branch); a pane's own worktree beside the repository (`kaptn/<name>`), `.env*` and `.kaptn/worktree.toml`'s `copy` list copied in, merged back as a real merge or deleted when it closes |
| `kaptn/src/settings.rs`, `prompt.rs` | kaptn's own settings; a helper's first prompt and where its answer goes |
| `kaptn/src/cli.rs`, `skill/SKILL.md` | `kaptn pane …` (list, spawn, send, read, wait, result, close, accounts, usage; `--json`; parsed with clap) and `kaptn notify`: one HTTP request each to the daemon's `/cli`; and the skill that teaches agents to use `kaptn pane` (installed into each agent's skills folder) |
| `kaptn/src/pane.rs` | One PTY child mirrored into a VT grid (late attach gets the exact screen), its state and cwd |
| `kaptn/src/agents.rs` | Agent definitions and accounts (one config dir each) |
| `kaptn/src/config.rs` | Reading and editing each agent's own settings files, key by key |
| `kaptn/src/files.rs` | Writing files whole or not at all (`write_atomic`), and reading kaptn's own (`read_state`: one that doesn't parse is kept as `.bad`, never overwritten) |
| `kaptn/src/saved.rs` | The open panes (`panes.json`): what comes back after the daemon stops — agents resuming their own conversation, shells in their folder, same ids |
| `kaptn/src/sessions.rs` | Each agent's newest conversation for a folder (new panes continue it) |
| `kaptn/src/usage.rs`, `statusline.rs`, `resume.rs` | Usage per account, Claude's limits via its status line, auto-continue |
| `app/src-tauri/src/lib.rs` | Finds or starts the daemon (`kaptn ensure`) and hands its port and token to the page |
| `app/src/client.ts` | The daemon connection (the window's, or the phone page's) |
| `app/src/terminals.ts` | The window's terminals: one xterm per pane, reused across re-renders, over that connection |
| `kaptn/src/changes.rs`, `files_pane.rs` | An agent's (or a flow run's) Changes and Files panes, daemon side: its diff against where it started (`worktrees::start_snapshot`, taken when an agent starts in a folder it shares, or a run's first run starts), its files read, written and undone, and the lock: nothing is written or undone while something works in that folder (`busy_in`), whatever the window allows |
| `app/src/sideViews.ts`, `ChangesPane.tsx`, `FilesPane.tsx`, `Editor.tsx` | Those panes in the window: views tied to their agent's pane (they close with it), the diff and the files, comments sent to the agent (or a follow-up flow run), and a minimal CodeMirror editor, loaded only when one opens |
| `app/src/useDaemon.ts` | What's running (panes, agents, accounts) and the events that change it |
| `kaptn/src/layout.rs` | The layout, owned by the daemon: its shape, revisions, and the changes the daemon makes itself |
| `app/src/useLayout.ts`, `layout.ts` | The window's side of the layout: edits as pure functions, sent with the revision they were made on |
| `app/src/commands.ts` | Every command and shortcut, in one table: the palette, the keyboard and the keycaps all read it |
| `app/src/App.tsx` | Wires the above to `Sidebar`, `TabBar` and `Panes` (split view, pane drag) |
| `app/src/drag.ts` | `startDrag`, the one drag gesture (threshold, pointer capture, `body.dragging`, click swallowing), and reordering |
| `app/src/widgets.tsx` | Small shared widgets: modal and sheet, palette, confirm, keycaps, context menu, rename and commit fields, state dot, `useEscape` |
| `app/src/Settings.tsx`, `AgentSettings.tsx`, `Usage.tsx`, `Memory.tsx`, `Review.tsx` | The pop-ups (Review: a pane's changes, comments on lines sent to its agent; the diff parsed in `diff.ts`) |

The daemon's state dir is `%LOCALAPPDATA%\kaptn` (Windows) or the platform equivalent, or `KAPTN_STATE_DIR`.
A development window (`pnpm tauri dev`) uses `kaptn-dev` instead (`KAPTN_DEV`), so it never touches the
installed kaptn's daemon, panes or accounts.
It holds `daemon.json` (port, token, pid), `daemon.lock`, `layout.json`, `panes.json`, `accounts.json`, `accounts/<id>/`
(each account's config dir), `limits/`, `daemon.log`, and `bin/` (the copy of the daemon that is running).

## Rules

- **A new agent is a TOML file.** If one needs code, add a field the code dispatches on. Never add
  `if agent == "..."`.
- **Windows, `kaptn pane` and agents' hooks speak one protocol.** All of them send `Req`s
  (`protocol.rs`), and `engine::dispatch` answers each one the same way whichever transport
  carried it. A new action is one `Req` variant and one arm in `dispatch`, plus the same change in
  `protocol.ts`. The engine knows no transport. The only request `server.rs` answers itself is
  `attach`, because terminal bytes need the WebSocket.
- **`/cli` is for pane verbs only** (list, spawn, send, read, wait, result, close, notify), plus reading
  accounts and usage. Changing settings or accounts, the layout and raw keystrokes belong to windows. Inside a pane, `kaptn` signs with the
  pane's own token (`KAPTN_PANE_TOKEN`), so the engine knows which pane asks. A helper (a pane
  another pane started, `parent`) may type into or close only its own panes. Helpers nest two
  deep at most. Nobody can `send` into a pane that is asking the user something. This is a policy,
  not a sandbox: the daemon's token is readable by anything the user runs. Scoped tokens come before
  remote access.
- **Every request with a `rid` gets exactly one reply.** Failures come back as `{"t":"error"}`, and
  `client.request` rejects with them. Callers `.catch(report)` so the status toast shows them. Slow work
  (usage scans, spawning, waits) comes back from `dispatch` as `Answer::Later`, so it never holds up the
  connection.
- **Locks are short and never nested across owners.** `St.panes` is a leaf: copy the panes out
  (`st.pane(id)`, `st.all_panes()`) before touching one. A pane releases its own locks before it
  emits an event, because the listeners read the pane and the daemon. Disk and database work
  (saving `panes.json`, opencode's DB) runs on its own thread, never under a lock or on the async
  runtime.
- **Files are written whole.** Every file kaptn writes goes through `files::write_atomic` (a temporary
  file, then a rename). Its own state files are read with `read_state`: only a missing file counts
  as empty. A file that can't be read is never written over.
- **Flow rules are pure.** What a run does next comes from `flow::next` over its event log, nothing
  else. A restart replays the log, and the property tests prove a rebuilt run ends the way the live
  one would. The runner only carries the rules out, and records what nodes report.
- **Credentials are never read.** Accounts are config dirs that the agents' own sign-in fills.
  kaptn never opens `auth.json`, `.credentials.json` or opencode's auth tables. From opencode's database
  it reads the `session` table only, read-only.
- **The layout is the daemon's** (`layout.rs`, typed, with a revision). A window edits it through
  `update()`, which sends the whole layout stamped with the revision it was made on. An edit made on
  an older revision comes back with the latest layout and is redone on that. The daemon itself places
  panes that `kaptn pane` starts, drops panes that end, and follows a `cd`, so no window has to, and
  several windows never race to do it. What a window looks at (active workspace, tabs, focus) stays its own when another window's change arrives (`keepView`). `localStorage` is only for per-window conveniences (theme,
  last agent picked).
- **Handlers registered once read state with `useLatest`**, not with refs that mirror state.
  `useLayout` keeps one ref because several updates can run before React re-renders.
- **Commands go in `commands.ts`.** A row there gives a palette entry, a shortcut (matched on
  `e.code`, so it works on any keyboard layout) and its keycap.
- **Colors, sizes and spacing come from tokens.** Themes set colors by role (`themes.ts`; every
  text color is fitted to 4.5:1 on every surface, `themes.check.ts`). Font sizes and spacing use
  the scales at the top of `main.css` (`--text-*`, `--sp-*`); `styles.check.ts` rejects raw values.
- **Complexity limits are errors:** ESLint `complexity` 12, clippy `cognitive_complexity` 20. Split a
  function into named pieces rather than raising the limit.

## Checking

```
node check.mjs          # rust lint + tests, types, ui lint, layout check, build, daemon smoke test
node check.mjs --e2e    # + the UI end to end: a real window driven over WebView2's DevTools port
```

Run it before every commit. Both the smoke test and the e2e run an isolated daemon (a temporary
`KAPTN_STATE_DIR`, build output in `target/test`, CDP port 9334, Vite on 1430). They never touch a
kaptn you are using. `E2E_KEEP=1` leaves the test window open to poke at.

## Releasing

```
node release.mjs        # the installer for this OS, in target/release/bundle (Windows: nsis/*.exe)
```

Installed (per user, no admin): the app, `kaptn` beside it on PATH, a Start menu entry. Typing `kaptn`
opens the window; a second launch focuses the first. Installing over a running kaptn is fine: the daemon
runs from its own copy, and the window offers to restart it into the new build (panes come back).
A version tag (`v0.2.0`) builds all three OSes on GitHub Actions, as a draft release.

Don't drive the UI with synthesized OS keystrokes (SendKeys and the like): they go to whatever window
has focus. Use the DevTools port, as `app/e2e.mjs` does.

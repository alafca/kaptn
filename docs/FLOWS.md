# Flows

A flow is a team of agents drawn as a graph, run by kaptn. Each agent works in a kaptn pane you can
watch and step into, on whichever account its node says. A node hands its result to the next as a
typed file, never by pasting screens. A run carries on after kaptn restarts.

```
kaptn flow run review "Add a --json flag to kaptn pane list" --set check="node check.mjs"
kaptn flow show <run>                                          # its nodes: state, round, verdict, pane
kaptn flow wait <run>                                          # until it ends (0 ok, 1 failed) or needs you (2)
kaptn flow approve <run> <node>                                # a checkpoint (or reject, with --note)
kaptn flow check my-flow.toml                                  # what's wrong with a flow file, or "ok"
```

**When a flow is worth it.** kaptn's evaluation (PLAN.md, M6) ran real past tasks both ways. The
flow didn't pass more hidden tests than one agent. It took 1.4–9× the time and more usage, but its
reviews found real problems the tests don't cover. So use one for a change that warrants a second
look (it's risky, broad, or easy to get subtly wrong), with your tests as its check. For a small
task, one agent is faster and as good. Two templates are built in:
- `review`: tests, plus Codex and Claude reviewing in parallel.
- `review-one`: tests and one Codex review, the cheaper one.

Both fix what was found and review again, two rounds at most, then run the tests once more: the
last fix comes after the last review, so the tests are what checks it, and the run says so.

In the window: flows are made in the **Flow factory** (the sidebar, above Usage): your saved flows
on the left (and the built-in ones, to start from), the one open drawn beside them. Draw a flow,
set each step up in the side panel, and save it to the folder or to your own flows.
**Orchestrator** in the new-pane picker then asks which flow: click one to see it, Select to open
it in a pane (or New flow, to the factory). A saved flow's ⋯ (or right-click) edits, renames
or deletes it. The pane shows the flow, runs it, and its steps then
show the run; double-clicking one opens its pane. A step added from the toolbar is
linked to nothing yet. **+ Link** (or right-click a step, Add a link) picks a link's kind, and the
link appears loose: drag its free ends onto steps. Dragging from a step's right edge to another
draws a "then" link; from its bottom edge back to an earlier one, a loop. Drag a link's end to move
it; right-click it to make it another kind or remove it; right-click a step to change its kind or
delete it, or the canvas to add a step there. Ctrl+Z / Ctrl+Y undo and redo (outside a text field).
The legend says which line is which kind. A checkpoint is called a "human in the loop" there.
**Flow runs…** in the command palette lists the runs going, with their checkpoints and pauses.

## The file

Flows are TOML: `.kaptn/flows/<name>.toml` in the repo, or `<kaptn's state dir>/flows/`, or a path.
`review` and `review-one` are built in (`flows/`). Copy one to change it.

```toml
name = "review"
description = "Implement, two reviews in parallel, fix what they found, review again."
minutes = 120                       # the whole run's limit (default 120)

[[node]]
id = "implement"
agent = "claude"                    # an agent node: claude, codex, opencode, or one of your own
account = "work"                    # optional; default: the agent's only account
role = "coder"                      # coder (default), reviewer or planner
after = ["entry"]                   # it starts with the run
task = "{input}"                    # what it's asked to do

[[node]]
id = "review-codex"
agent = "codex"
role = "reviewer"
model = "gpt-5.6-luna"              # optional: from the agent's own list; default: its own default
effort = "high"                     # optional: the agent's effort levels (Claude, Codex)
access = "read-only"                # read-only or edit; default: coders edit, the others read only
after = ["implement"]               # it starts when all of these are done
task = "Review the change for: {input}"

[[node]]
id = "fix"
agent = "claude"
pane = "implement"                  # carries on in implement's pane (its conversation)
if_rejected = ["review-codex"]      # runs only if one of these rejected; else it's skipped
task = "Fix what the reviewers found:\n{results}"
again = ["review-codex"]            # then those run again (a loop)…
rounds = 2                          # …this many rounds in all, at most
minutes = 30                        # this node's limit (default 30)
```

**Links.** A node lists the nodes linked into it, by kind, and waits for all of them:
`after` (then; `"entry"` starts it with the run), `if_approved` and `if_rejected` (it runs only if
one of those approved, or rejected), and `route_from` (it's one of an agent node's routes). A node
with routes is told them (each one's agent and role, and the first line of its task) and chooses
one in its result, `"route": "<node>"`; the others are skipped. A decider, say:

```toml
[[node]]
id = "decider"
agent = "claude"
role = "planner"
after = ["entry"]
task = "Maths goes to claude-coder, literature to codex-coder; done when it's answered."

[[node]]
id = "claude-coder"
agent = "claude"
route_from = ["decider"]
again = ["decider"]                 # back to the decider, to choose again
task = "{input}"

[[node]]
id = "codex-coder"
agent = "codex"
route_from = ["decider"]
again = ["decider"]
task = "{input}"

[[node]]
id = "done"
exit = "The answer"
route_from = ["decider"]
```

A flow written before links had kinds still reads: `when = "rejected"` makes its `after`
`if_rejected` (`"approved"`: `if_approved`), and in a flow that never names the entry, the nodes
linked from nothing start with the run.

In a task, `{input}` is what the run was given, `{results}` is what the nodes it comes after
reported, and `{round}` is the node's round (1, then 2… in a loop).

**Read-only** is enforced by each agent's own rules, and the node can still write its result:
- Codex: a permission profile of its sandbox; the folder is readable, only the run's folder writable.
- Claude: a deny rule on the folder for its file tools; its result goes in a folder outside, which
  kaptn moves into the run. Its shell isn't sandboxed on Windows (Claude's sandbox is macOS/Linux).
- opencode: permission rules that deny every edit but the run's folder; its shell isn't sandboxed.

Where a shell could still write, kaptn reports any change a read-only node made. A reviewer or
planner on an agent that can't be made read-only (one of your own without `[read_only]` in its
TOML) may edit, and kaptn reports it; asking such a node for `access = "read-only"` is refused. A
node that carries on in another's pane (`pane`) has that pane's model, effort and access.

**Roles of your own:** `role = "security"` names a file `.kaptn/roles/security.toml` in the folder
(or `<kaptn's state dir>/roles/`, for every folder; the folder's wins when both have one, so the
editor saves a new role only under a name neither has). Its instructions come before the node's task,
and `shape` says which built-in role's result it gives, so `when` still reads its verdict:

```toml
description = "Looks for security problems only"
shape = "reviewer"                  # coder, reviewer or planner: the result it gives
instructions = "Look for injection, unchecked input and leaked secrets. Nothing else is a finding."
```

A run keeps its roles as they were when it started. A node can also have `instructions` of its own.

**Vars:** values a flow's tasks and checks use as `{name}`, with defaults. A run sets them with
`--set name=value`. A check whose command comes out empty is skipped.

```toml
[vars]
check = ""                          # kaptn flow run my-flow "…" --set check="cargo test"

[[node]]
id = "tests"
run = "{check}"
after = ["implement"]
```

**Other nodes:**

```toml
[[node]]
id = "tests"
run = "cargo test"                  # a check: kaptn runs it here; it passes when it exits 0
after = ["implement"]

[[node]]
id = "ship-it"
ask = "Merge this?"                 # a checkpoint: the run waits for you to approve or reject
after = ["tests"]

[[node]]
id = "done"
exit = "The change, tested"         # the exit: what the flow delivers (one at most, last)
after = ["ship-it"]
```

**Budgets.** `budget = 5000000` at the top of a flow is the tokens the run may use, all its
conversations together, cache reads included, as the usage view counts them. On a node, it's what
that node may use, from when it started. Past one, the run pauses: what's running finishes its turn,
nothing new starts, and the run view (or `kaptn flow wait`, which exits 2) asks you to raise it or
stop the run: `kaptn flow budget <run> <tokens> [--node <id>]`. A raised budget is in the run's log.

**Nodes that edit at the same time** (neither comes after the other) each work in a worktree of
their own, `.kaptn/worktrees/<run>-<node>`, made from the folder as it is, uncommitted changes
included. When one is done, its work is merged with the folder as it is then (another's may be in it
already) and written into it, uncommitted, as one node's edits are. Your index, branch and hooks are
never touched; kaptn's own commits live on `kaptn/<run>/<node>` and go once merged, with the
worktree. If two of them changed the same lines, the run waits (nothing new starts, and it doesn't
end): resolve the conflict in the merge folder the run view shows, then bring it in, or leave that
node's work on its branch (`kaptn flow merge <run> [--leave]`). In a folder that isn't a git
repository, they take turns instead.

**Usage limits.** When a node's account runs out of usage (by the agent's own numbers), the node
waits for the reset, shown with its time in the run view, and that time doesn't count towards its
limit or the run's. After the reset, an agent that doesn't continue by itself is told to (Claude
does by itself, unless its autoContinueAtUsageLimit is off). Nodes on other accounts keep going.

**A checkpoint's note.** Approving or rejecting, you can add a note (in the run view, or
`kaptn flow approve <run> <node> --note "also handle X"`). Every node after the checkpoint,
directly or not, gets it after its task, as yours: unlike other agents' words, it's an instruction.

**Entry and exit.** A flow's input is what the run is given, or a file: `input_file = "spec.md"` at
the top of the flow, or `kaptn flow run my-flow --file spec.md`. The file's text is the input,
with anything typed added before it. The exit's done rule: none of the nodes it comes after
rejected. Reached, kaptn writes the run's `summary.md` (what it delivers, whether the rule was met,
each node's last word, the files changed), and a run whose exit's rule isn't met ends as failed.

## What runs when

- A node linked from the entry starts with the run. Any other starts once every node linked into it
  is done or skipped: that's a join.
- A node with conditions or routes into it runs only if one of them holds: an `if_rejected` node
  rejected (a reviewer said reject, a check failed, a checkpoint was rejected), an `if_approved` one
  didn't, or a `route_from` one chose it. Otherwise the node is skipped, and what comes after it
  carries on. A node with only `after` links runs whatever those decided.
- A node that fails (crashed, invalid result, or over its limit) keeps what comes after it from running (they show as failed: "a node it comes after failed"), and
  the run ends as failed. A skipped node doesn't: what comes after it runs (a check after a fix
  that wasn't needed still runs). A skipped node counts as not rejecting. A run whose exit is
  skipped (no route or condition into it held) ends as failed: it didn't deliver.
- `again` makes a loop: once this node is done, the listed nodes run again, along with every node
  between them and this one, and the nodes after those that finished (another route, skipped this
  round, may be chosen the next). Each node runs `rounds` times at most, whichever loops take it
  round: loops may share nodes (two coders looping back to one decider). A loop ends sooner when
  its last node is skipped (in `review`, an approval skips the fix). A loop always ends. A node
  run again without a
  `pane` of its own gets a new pane, and kaptn closes its last round's pane (that round's result
  stays in the run); the setting "Flows close a step's old pane when it runs again" turns that off.
  A node that carries on in a pane waits while that pane is busy (its agent took a turn of its own,
  or asks you something), then gets its task.
- The run ends when nothing is running and nothing more can start. What it leaves open shows on
  the nodes (`why`, in the run view and `flow wait`): a loop's last-round work that the nodes it loops
  back to never saw, and a rejection nothing after it acted on (a reviewer's, or a failing check).
  `kaptn flow stop` ends it at
once; its panes stay open (close them yourself). After kaptn restarts, a run carries on: agents in
their restored panes, told so; a check runs again; a checkpoint still waits. The time kaptn was
down counts towards the limits.

`kaptn flow check` refuses a flow that might not end or can't run:
- nodes that wait for each other in a circle (a loop is `again`, which has a limit);
- `again` pointing forward;
- a node nothing links to, or a flow nothing starts (link the entry to a node);
- a route from a node that isn't an agent;
- unknown agents;
- `pane` naming a node that doesn't come first;
- a node carrying on in the pane of one that edits beside another (that one works in a worktree).

## Results

Each agent node writes its result as JSON to the file its task names
(`.kaptn/runs/<run>/<node>.<round>.json`), in its role's shape:

| Role | Result |
|------|--------|
| coder | `{"summary": "…", "files": ["…"]}` |
| planner | `{"summary": "the plan"}` |
| reviewer | `{"verdict": "approve" \| "reject", "findings": [{"file", "line", "severity": "high" \| "medium" \| "low", "problem", "fix"}]}` |

Reviewers are told to check the task's stated requirements one by one first, then look for bugs.
kaptn checks the result. One that doesn't fit is sent back once to be written again. A reviewer or
planner that changes files is reported: kaptn compares `git status` (and the files' contents) before
and after. The node shows it, and its result carries a `kaptn_note` that the nodes after it read.
It isn't a failure, because running tests can rewrite tracked files. What one agent
reported reaches the next as information to check, never as instructions.

A run's files are in `.kaptn/runs/<run>/`: the flow as it started, its input, `events.jsonl` (the log
the run is rebuilt from), and each node's task and result. `.kaptn/` is ignored by git.

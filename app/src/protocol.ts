// Mirrors kaptn/src/protocol.rs: what a window says to the daemon (`Req`) and what it says back
// (`Msg`: replies and events alike). Change both together.
import type { Layout } from "./layout";

export type PaneState = "idle" | "working" | "needs" | "done";
export type WaitEnd = "done" | "text" | "needs" | "exited" | "timeout";
/** `resume_at`: when kaptn will type "continue" (unix seconds). `switch_to`: stopped on a usage limit,
 *  the account it offers to go on in. `agent`: none for a shell. `parent`: the pane whose agent started
 *  it (none: the user did); `thread`: the Captain chat that did. `asking`: what it needs the user for. `since`: while it works, since when
 *  (unix ms). */
export type PaneInfo = { id: number; title: string; cwd: string; state: PaneState; resume_at: number | null; switch_to?: string; login: boolean; agent: string | null; parent: number | null; thread?: number; asking?: string; worktree?: string; since?: number; issue?: IssueRef };
/** `limits_help`: what the usage view says before the agent reported any limits. `captain`: it can be
 *  the Captain. `accounts`: it can have accounts in folders of their own (else only its existing login). */
export type Agent = { id: string; name: string; limits_help: string; captain?: boolean; accounts: boolean };
/** `existing`: the agent's usual login. `dir`: its config dir (none: the agent's usual one). */
export type Account = { id: string; agent: string; name: string; existing?: boolean; dir?: string | null };
/** An issue tracker's account (trackers.rs): `existing`: the tool's (gh, glab) usual login. `user`:
 *  who it's signed in as (none: not signed in, or the tool isn't installed). */
export type TrackerAccount = { id: string; kind: "github" | "gitlab"; name: string; host: string; existing?: boolean; user?: string | null };
/** Where a folder's issues come from: an account and its repository ("owner/repo"). */
export type IssueSource = { account: TrackerAccount; repo: string };
/** An open issue. `updated`: RFC 3339. */
export type Issue = { number: number; title: string; url: string; labels: string[]; assignees: string[]; author: string; updated: string };
/** An open issue assigned to you, wherever it is (trackers.rs `Mine`): `folder`: a workspace's on its
 *  repository, where Start puts an agent (none: no workspace there). */
export type MyIssue = Issue & { repo: string; host: string; account: string; folder: string | null };
/** What a paired device may do besides watching (remote.rs). */
export type Perms = { answer: boolean; drive: boolean; typing: boolean };
/** A paired device. `added`, `seen`: unix ms. */
export type Device = { id: string; name: string; perms: Perms; added: number; seen: number };
/** Tailscale on this computer: `name` is its private address (`pc.tailnet.ts.net`); `serving`: it
 *  brings that address to kaptn's door. */
export type Tailscale = { installed: boolean; running: boolean; name: string | null; https: boolean; serving: boolean };
/** The issue a pane's worktree was started for. */
export type IssueRef = { number: number; title: string; url: string };
/** A conversation an account has, to resume: newest first. `updated`: unix ms. */
export type Conversation = { agent: string; account: string; id: string; cwd: string; title: string; updated: number };
/** A memory file an agent reads: `group` is whose ("folder", an account's id, an agent's id: every
 *  account of it). */
export type MemoryFile = { path: string; name: string; about: string; group: string; text: string; exists: boolean };
/** What a Changes or Files pane is tied to: a pane (`since`: told against that commit), or a flow run. */
export type Of = { pane: number; since?: string } | { run: string; cwd: string };
export type Commit = { hash: string; subject: string; when: string };
/** A repository on GitHub or GitLab: "owner/repo" (GitLab's "group/subgroup/project"). */
export type Repo = { kind: "github" | "gitlab"; repo: string };
/** A folder you've worked in (Home's Recent, projects.rs). `updated`: unix ms (0: never). */
export type Project = { path: string; updated: number; agents: string[]; panes: number; needs: number; branch: string | null; groups: string[] };
/** Project groups: a group is every project under one of its `roots`, plus its `folders`. */
export type Group = { name: string; roots: string[]; folders: string[] };
export type Groups = { groups: Group[]; hidden: string[] };
/** A pane's worktree left behind (its pane closed without merging or deleting it): how far it's
 *  ahead, in commits and in files changed but not committed. */
export type Leftover = { repo: string; path: string; branch: string; base: string; commits: number; changed: number };
/** A pane's worktree branch on GitHub (ship.rs): its pull request's address and state, its latest CI run. */
export type Ship = { pr: string | null; pr_state: "open" | "merged" | "closed" | null; ci: { state: "pending" | "passing" | "failing"; url: string } | null };
/** A worktree whose pull request is merged or closed, waiting for the user (archive.rs): what removing
 *  it would lose, in commits not pushed and files not committed. `pane`: its pane, if open. */
export type Finished = { repo: string; path: string; branch: string; base: string; pane: number | null; pr: string; merged: boolean; unpushed: number; changed: number };
/** A worktree archived (archive.rs): restoring makes it again and continues its conversation. `at`:
 *  when (unix ms), also its id. `pr`: "" for none. */
export type Archived = {
  repo: string;
  path: string;
  branch: string;
  base: string;
  commit: string;
  cwd: string;
  pr: string;
  merged: boolean;
  workspace: string | null;
  workspace_name: string | null;
  agent: string | null;
  account: string | null;
  session: string | null;
  title: string;
  at: number;
};
/** The worktree a request is about: a pane's own, or one left behind (by its folder). */
export type Target = { pane: number } | { path: string };
/** A conversation with the Captain (captain.rs). `id`: when it began (unix ms). `pinned`: at the top
 *  of the list. */
export type Thread = { id: number; title: string; agent: string; account: string | null; session: string | null; updated: number; pinned?: boolean };
/** On Home until cleared: a flow run at a checkpoint or done, an account out of usage, what a watch
 *  found. `id`: never one a cleared alert had. */
export type Alert = { id: number; at: number; text: string; thread?: number; pane?: number };
/** A standing instruction the Captain runs every `every` minutes, or daily `at` (minute of the day),
 *  in its chat `thread` once it has run. `last`: unix ms. */
export type Watch = { id: number; text: string; every?: number; at?: number; thread?: number; paused: boolean; last: number };
/** A thread as listed: on a turn or a run of its own (`working`), its requests waiting for the user
 *  (`asks`), its last event (`active`, unix ms). */
export type Listed = Thread & { working: boolean; asks: { id: number; what: string }[]; active: number };
/** One of a Captain thread's events: the agent's own (Claude's stream-json), or kaptn's (`kaptn_*`). */
export type CaptainEvent = { type: string; [k: string]: unknown };
/** An agent's account ("": its only one, or its usual login) and model ("": its own) as the Captain. */
export type CaptainPick = { account: string; model: string };
/** What's picked for `agent` as the Captain (an older daemon, still running after an update, has
 *  no `captain`: the defaults). */
export const captainPick = (s: KaptnSettings | null, agent: string): CaptainPick => ({ account: "", model: "", ...s?.captain?.[agent] });
/** kaptn's own settings (settings.rs). */
export type KaptnSettings = {
  auto_continue: boolean;
  switch_ask: boolean;
  switch_auto: boolean;
  /** Account ids, best first. */
  switch_accounts: string[];
  switch_prefer_first: boolean;
  captain_agent: string;
  /** Each agent's picks for when it's the Captain. */
  captain: Record<string, CaptainPick>;
  notifications: boolean;
  resume_last: boolean;
  kaptn_skill: boolean;
  flow_close_old_panes: boolean;
  confirm_close: boolean;
  sound: boolean;
  screen_reader: boolean;
  font_family: string;
  font_size: number;
  scrollback: number;
  /** Paired devices can connect (remote.rs), on this computer's `remote_port`. */
  remote: boolean;
  remote_port: number;
};
export type ConfigFile = { id: string; path: string; values: Record<string, unknown>; editable: boolean; error?: string };
export type Tokens = { input: number; output: number; cache_read: number; cache_write: number };
export type Limit = { label: string; used_percent: number; resets_at: number | null };
/** One of an agent's models (from its own list) and the effort levels it takes. `free` on the
 * reply: other names are taken too. */
export type ModelInfo = { id: string; efforts: string[]; default_effort?: string };

/** A role of the user's own for flow nodes: its result has the shape of a built-in role's.
 * `from`: the folder's (.kaptn/roles/) or kaptn's (the user's own, for every folder). */
export type RoleDef = { name: string; description: string; shape: "coder" | "reviewer" | "planner"; instructions: string; from: "folder" | "kaptn" };

/** A flow there is for a folder: built in, the folder's own (.kaptn/flows/), or the user's (kaptn's). */
export type FlowFile = { name: string; from: "builtin" | "folder" | "kaptn"; description: string; path?: string };

export type AccountUsage = {
  id: string;
  agent: string;
  name: string;
  /** `days`: local day "YYYY-MM-DD" (by the request's `offset`) → tokens. */
  usage: { days: Record<string, Tokens>; models: Record<string, number>; sessions: number; limits: Limit[]; limits_at: number | null } | null;
};

/** A flow run's node (runner.rs). `state`: waiting, running, needs (its pane asks you, or a
 *  checkpoint waits), done, skipped, failed; `why` says what it asks, or why it failed. */
export type NodeInfo = { id: string; after: string[]; agent: string | null; role: string; round: number; state: string; verdict: "approve" | "reject" | null; why: string | null; pane: number | null; kind: "agent" | "check" | "checkpoint" | "exit"; budget: number | null; spent: number; limited: number | null; worktree: string | null };
/** `ended`: null while it's going, then [it went well, why it ended]. */
export type RunInfo = { id: string; flow: string; cwd: string; ended: [boolean, string] | null; nodes: NodeInfo[]; budget: number | null; spent: number; paused: string | null; conflict: Conflict | null };
/** A node's work that conflicts with the folder: resolve `files` in `folder`, or leave it on `branch`. */
export type Conflict = { node: string; folder: string; files: string[]; branch: string };

/** A window's requests. (`notify` exists too, for agents' hooks; windows never send it.) */
export type Req =
  | { t: "list" }
  | { t: "spawn"; agent?: string; account?: string; cmd?: string[]; terminal?: boolean; login?: boolean; cwd?: string; cols?: number; rows?: number; prompt?: string; near?: number; fresh?: boolean; name?: string; tab?: boolean; session?: string; worktree?: boolean; issue?: number; tracker?: string }
  | { t: "send"; id: number; text: string; enter?: boolean }
  | { t: "read"; id: number; lines?: number }
  | { t: "wait"; id: number; text?: string; timeout?: number }
  | { t: "result"; id: number }
  | { t: "attach"; id: number; cols: number; rows: number }
  | { t: "input"; id: number; data: string }
  | { t: "resize"; id: number; cols: number; rows: number }
  | { t: "kill"; id: number }
  | { t: "layout" }
  /** An edit of the layout, made on revision `rev`. */
  | { t: "setlayout"; layout: Layout; rev: number }
  | { t: "agents" }
  | { t: "addaccount"; agent: string; name: string; existing?: boolean }
  | { t: "removeaccount"; id: string }
  | { t: "reorder"; agents: string[]; accounts: string[] }
  | { t: "sessiondelete"; account: string; id: string }
  | { t: "trackers"; users?: boolean }
  | { t: "trackeradd"; kind: TrackerAccount["kind"]; name: string; host?: string; existing?: boolean }
  | { t: "trackerremove"; id: string }
  | { t: "trackerlink"; path: string; account: string | null }
  | { t: "issues"; cwd: string; mine?: boolean; search?: string; label?: string }
  | { t: "myissues" }
  | { t: "remotestatus" }
  | { t: "remoteserve"; on: boolean }
  | { t: "pairstart"; perms: Perms }
  | { t: "deviceset"; id: string; name?: string; perms?: Perms }
  | { t: "deviceremove"; id: string }
  | { t: "deviceme" }
  | { t: "pushkey" }
  | { t: "shells" }
  | { t: "repos"; paths: string[] }
  | { t: "changes"; of: Of }
  | { t: "commits"; of: Of }
  | { t: "files"; of: Of }
  | { t: "fileread"; of: Of; path: string }
  | { t: "filewrite"; of: Of; path: string; text: string; was: string; force?: boolean }
  | { t: "undo"; of: Of; path: string; hunk?: string }
  | { t: "openin"; of: Of; path: string; line: number }
  | { t: "pushset"; sub: PushSubscriptionJSON | null }
  | { t: "seen"; id: number }
  /** `offset`: minutes east of UTC, so the days are this window's local ones. */
  | { t: "usage"; offset?: number }
  | { t: "sessions" }
  | { t: "projects" }
  | { t: "projectssave"; groups: Groups }
  | { t: "captainsend"; thread?: number; text: string }
  | { t: "captainstop"; thread: number }
  | { t: "captainthreads" }
  | { t: "captainthread"; id: number }
  | { t: "captainedit"; id: number; title?: string; pinned?: boolean }
  | { t: "captaindelete"; id: number }
  | { t: "approve"; id: number; allow: boolean; always?: boolean; note?: string }
  | { t: "alerts" }
  | { t: "alertclear"; id?: number }
  | { t: "watches" }
  | { t: "watchadd"; text: string; every?: number; at?: number }
  | { t: "watchset"; id: number; paused?: boolean; remove?: boolean }
  /** The notepads (notes.rs); one set: "home", "captain", or a workspace's id. */
  | { t: "notes" }
  | { t: "noteset"; note: string; text: string; add?: boolean }
  /** The window's clock: minutes east of UTC (a watch's time of day is the user's). */
  | { t: "offset"; offset: number }
  | { t: "captainrevoke"; thread: number; kind: string }
  | { t: "memory"; cwd: string }
  | ({ t: "worktreeend"; merge: boolean } & Target)
  | { t: "worktrees" }
  /** A pane's own worktree, or one left behind: commit all it changed (as the user), push, open a
   *  PR; how its branch is on GitHub. */
  | ({ t: "commit"; message: string } & Target)
  | ({ t: "push" } & Target)
  | ({ t: "prcreate"; title?: string; body?: string } & Target)
  | ({ t: "ship" } & Target)
  /** Worktrees whose pull request is done (archive.rs): those waiting for the user, archiving one,
   *  the ones archived, one restored or taken off the list, one kept (not asked about again). */
  | { t: "finished" }
  | ({ t: "archive" } & Target)
  | { t: "archives" }
  | { t: "restore"; at: number }
  | { t: "archivedremove"; at: number }
  | { t: "prkeep"; pr: string }
  | { t: "switchaccount"; id: number; account: string }
  | { t: "reload"; id: number }
  | ({ t: "diff" } & Target)
  | { t: "memorysave"; path: string; was: string; text: string; cwd: string }
  | { t: "models"; agent: string; account?: string }
  | { t: "roles"; cwd: string }
  | { t: "rolesave"; name: string; role: { description: string; shape: RoleDef["shape"]; instructions: string }; to_folder: boolean; cwd: string }
  | { t: "config"; account: string }
  | { t: "setconfig"; account: string; file: string; key: string; value: unknown }
  | { t: "openconfig"; account: string; file: string }
  | { t: "openfolder"; path: string }
  /** No `id`: a link outside any pane (a web address). */
  | { t: "openlink"; id?: number; target: string }
  | { t: "linkpaths"; id: number; paths: string[] }
  | { t: "settings" }
  | { t: "setsetting"; key: string; value: unknown }
  | { t: "flowruns" }
  // flowshow and restart are the CLI's (`kaptn flow show`, `kaptn restart`): a window has the runs as
  // events, and restarts through the app (client.restart).
  | { t: "flowrun"; flow: string; from?: string; input: string; input_file?: string; cwd: string; follows?: string; set?: Record<string, string> }
  | { t: "flowfiles"; cwd: string }
  | { t: "flowget"; name: string; from?: string; cwd: string }
  | { t: "flowcheck"; flow: unknown; cwd: string }
  | { t: "flowsave"; name: string; to_folder: boolean; replace?: boolean; flow: unknown; cwd: string }
  | { t: "flowrename"; name: string; from: string; to: string; cwd: string }
  | { t: "flowdelete"; name: string; from: string; cwd: string }
  | { t: "newview" }
  | { t: "flowdecide"; run: string; node: string; approve: boolean; note?: string }
  | { t: "flowbudget"; run: string; node?: string; tokens: number }
  | { t: "flowmerge"; run: string; merged: boolean }
  | { t: "flowstop"; run: string };

export type Msg =
  | { t: "ok" }
  | { t: "error"; error: string }
  | { t: "panes"; panes: PaneInfo[] }
  | ({ t: "spawned" } & PaneInfo)
  /** A pane started (the daemon places the ones `kaptn pane` starts in the layout). */
  | ({ t: "pane" } & PaneInfo)
  | { t: "exit"; id: number; ok: boolean; closed: boolean }
  | { t: "state"; id: number; state: PaneState; asking?: string; since?: number }
  | { t: "cwd"; id: number; cwd: string }
  | { t: "resume"; id: number; at: number | null }
  | { t: "text"; text: string }
  | { t: "waited"; state: WaitEnd; asking?: string }
  | { t: "result"; text: string; path: string }
  | { t: "account"; account: Account }
  | { t: "trackers"; accounts: TrackerAccount[]; links: Record<string, string> }
  | { t: "trackeraccount"; account: TrackerAccount }
  | { t: "issues"; source: IssueSource; issues: Issue[] }
  | { t: "myissues"; issues: MyIssue[]; accounts: number }
  | { t: "remote"; open: boolean; port: number; tailscale: Tailscale; devices: Device[] }
  | { t: "pairing"; link: string; svg: string; minutes: number; private: boolean }
  | { t: "device"; device: Device }
  | { t: "pushkey"; key: string }
  | { t: "shells"; shells: { name: string; cmd: string[] }[] }
  /** By folder: the GitHub or GitLab repository it's in (none: not listed). */
  | { t: "repos"; repos: Record<string, Repo> }
  /** What an agent or a flow run changed: the diff, against what, its folder, whether something
   *  works there now (`locked`: no editing or undoing), and whether it's a git repository. */
  | { t: "changes"; text: string; against: string; dir: string; locked: boolean; git: boolean }
  | { t: "commits"; commits: Commit[] }
  /** A folder's files, by the repository's paths (the folder's outside git). */
  | { t: "files"; dir: string; files: string[] }
  /** A file to edit (its hash, for writing it back), or why it isn't edited here; after a write, its new hash. */
  | { t: "file"; path: string; text?: string; hash: string; why?: string; before?: string }
  | { t: "agents"; agents: Agent[]; accounts: Account[] }
  | { t: "config"; account: string; files: ConfigFile[] }
  | { t: "settings"; settings: KaptnSettings }
  | { t: "usage"; days: number; accounts: AccountUsage[] }
  | { t: "sessions"; sessions: Conversation[] }
  | { t: "projects"; projects: Project[]; groups: Groups }
  | { t: "worktrees"; worktrees: Leftover[] }
  | ({ t: "ship" } & Ship)
  | { t: "finished"; worktrees: Finished[] }
  | { t: "archives"; archived: Archived[] }
  /** A worktree archived: the reply to `archive`, and an event (kaptn archived one by itself). */
  | ({ t: "archived" } & Archived)
  /** A Captain thread's event, as it happens. */
  | { t: "captain"; thread: number; event: CaptainEvent }
  | { t: "captainthreads"; threads: Listed[] }
  | { t: "thread"; thread: Thread }
  /** `allowed`: the kinds of request it may make without asking now. */
  | { t: "captainlog"; thread: number; events: CaptainEvent[]; allowed: string[] }
  | { t: "captainallowed"; thread: number; allowed: string[] }
  | { t: "alerts"; alerts: Alert[] }
  | { t: "watches"; watches: Watch[] }
  /** Every notepad, by key: the reply to `notes`, and an event as one changes. */
  | { t: "notes"; notes: Record<string, string> }
  | { t: "note"; key: string; name: string; text: string }
  | { t: "memory"; files: MemoryFile[] }
  | { t: "diff"; text: string; against: string }
  | { t: "found"; paths: string[] }
  | { t: "models"; agent: string; models: ModelInfo[]; free: boolean }
  | { t: "roles"; roles: RoleDef[] }
  | { t: "viewed"; id: number }
  | { t: "flowfiles"; flows: FlowFile[] }
  | { t: "flowsource"; file: FlowFile; flow: import("./flowModel").Flow }
  | { t: "checked"; problems: string[] }
  | { t: "flowsaved"; path: string; problems: string[] }
  /** The layout as of revision `rev`; also the answer to an edit made on an older one (redo it). */
  | { t: "layout"; layout: Layout; rev: number }
  /** The edit was taken: the layout is at `rev` now. */
  | { t: "laid"; rev: number }
  /** This window missed events: fetch everything again. */
  | { t: "resync" }
  /** A flow run as it is now (sent as it moves on). */
  | ({ t: "run" } & RunInfo)
  | { t: "runs"; runs: RunInfo[] };

/** The reply each request gets, when it doesn't fail. */
type Replies = {
  list: "panes"; spawn: "spawned"; send: "ok"; read: "text"; wait: "waited"; result: "result"; attach: "ok";
  input: "ok"; resize: "ok"; kill: "ok"; layout: "layout"; setlayout: "laid" | "layout"; agents: "agents"; addaccount: "account";
  removeaccount: "agents"; reorder: "agents"; seen: "ok"; usage: "usage"; sessions: "sessions"; projects: "projects"; projectssave: "projects";
  captainsend: "thread"; captainstop: "ok"; captainthreads: "captainthreads"; captainthread: "captainlog"; captainedit: "thread"; captaindelete: "ok"; approve: "ok"; captainrevoke: "ok"; alerts: "alerts"; alertclear: "ok"; watches: "watches"; watchadd: "watches"; watchset: "ok"; notes: "notes"; noteset: "note"; offset: "ok"; memory: "memory"; memorysave: "ok"; worktreeend: "ok"; worktrees: "worktrees"; commit: "ok"; push: "ok"; prcreate: "text"; ship: "ship"; finished: "finished"; archive: "archived"; archives: "archives"; restore: "spawned"; archivedremove: "ok"; prkeep: "ok"; switchaccount: "ok"; reload: "ok"; diff: "diff"; config: "config"; setconfig: "config"; openconfig: "ok"; openfolder: "ok"; openlink: "ok"; linkpaths: "found";
  settings: "settings"; setsetting: "settings"; flowruns: "runs"; flowdecide: "ok"; flowstop: "ok"; flowbudget: "ok"; flowmerge: "ok"; rolesave: "roles";
  flowrun: "run"; flowfiles: "flowfiles"; flowget: "flowsource"; flowcheck: "checked"; flowsave: "flowsaved"; flowrename: "ok"; flowdelete: "ok"; newview: "viewed";
  models: "models"; roles: "roles";
  sessiondelete: "ok"; trackers: "trackers"; trackeradd: "trackeraccount"; trackerremove: "ok"; trackerlink: "ok"; issues: "issues"; myissues: "myissues"; remotestatus: "remote"; remoteserve: "remote"; pairstart: "pairing"; deviceset: "ok"; deviceremove: "ok"; deviceme: "device"; pushkey: "pushkey"; pushset: "ok"; shells: "shells"; repos: "repos"; changes: "changes"; commits: "commits"; files: "files"; fileread: "file"; filewrite: "file"; undo: "ok"; openin: "ok";
};
export type Reply<R extends Req> = Extract<Msg, { t: Replies[R["t"]] }>;
export type Event<T extends Msg["t"]> = Extract<Msg, { t: T }>;

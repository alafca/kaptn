//! Flows (M6): a team of agents as a graph, run by kaptn. This module is the format, the checker
//! that refuses graphs that might not end, and the rules for running one, as pure functions: a run
//! is its event log (`replay`), and `next` says what happens now. runner.rs carries that out with
//! panes; docs/FLOWS.md describes the format for people and agents writing flows.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// A flow file (`.kaptn/flows/<name>.toml`).
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Flow {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// The whole run's limit.
    #[serde(default = "run_minutes")]
    pub minutes: u64,
    /// Tokens the run may use (all its conversations, cache reads included). Reached, it pauses and
    /// asks the user: raise it, or stop. None: no budget.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<u64>,
    /// Values its tasks and checks use as `{name}`, with their defaults; a run can set them
    /// (`kaptn flow run … --set name=value`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub vars: BTreeMap<String, String>,
    /// Its entry: a file (relative to the folder) whose text is the run's input, with whatever the
    /// run is given added. None: the input is what the run is given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_file: Option<String>,
    #[serde(rename = "node")]
    pub nodes: Vec<Node>,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    /// An agent node: which agent, as which account (default: its only one), in which role.
    pub agent: Option<String>,
    pub account: Option<String>,
    #[serde(default)]
    pub role: Role,
    /// A role of the user's own (roles.rs), which `role` is the shape of; set when the flow is read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_name: Option<String>,
    /// What it's told before its task (a role's instructions, or the node's own).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instructions: String,
    /// An agent node's model (from its agent's own list) and effort. None: the agent's own default.
    pub model: Option<String>,
    pub effort: Option<String>,
    /// What it may change: `read-only` (enforced by its agent's own sandbox; its result can still be
    /// written) or `edit`. None: coders edit; reviewers and planners are read-only where their agent
    /// can be made so, else they may edit and kaptn reports what they changed.
    pub access: Option<Access>,
    /// What an agent node is asked to do. `{input}`: the run's input; `{results}`: what the nodes
    /// it comes after reported; `{round}`: its round (1, then more in a loop).
    #[serde(default)]
    pub task: String,
    /// A check node: a command kaptn runs in the flow's folder; it passes when it exits 0.
    pub run: Option<String>,
    /// A checkpoint: the run waits for the user to approve or reject, asking this.
    pub ask: Option<String>,
    /// The exit: what the flow delivers. Reached, kaptn writes the run's summary; it passes (its
    /// done rule) when none of the nodes it comes after rejected, and a run whose exit doesn't fails.
    pub exit: Option<String>,
    /// The links into it, by kind; it waits for every node they come from. `after`: it comes after
    /// them ("entry": it starts with the run). `if_approved` / `if_rejected`: it runs only if one of
    /// them approved (a node that gives no verdict, done, counts) or rejected. `route_from`: it's one
    /// of these agent nodes' routes, and runs only if one of them chose it. A node with conditions or
    /// routes into it of which none holds is skipped.
    #[serde(default)]
    pub after: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub if_approved: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub if_rejected: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub route_from: Vec<String>,
    /// Once it's done, these nodes (and those between them and it) run again: a loop. A node runs
    /// `rounds` times in all at most (its loop's), whichever loops take it round: loops may share
    /// nodes. A loop ends sooner when its last node is skipped.
    #[serde(default)]
    pub again: Vec<String>,
    #[serde(default = "loop_rounds")]
    pub rounds: u32,
    /// An agent node that carries on in an earlier node's pane (its conversation), not a new one.
    pub pane: Option<String>,
    /// This node's limit.
    #[serde(default = "node_minutes")]
    pub minutes: u64,
    /// Tokens this node may use (from when it started, in its pane's conversation); reached, the run
    /// pauses and asks, as for the run's budget.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<u64>,
    /// Where the editor draws it: x, y.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<[f64; 2]>,
}

fn run_minutes() -> u64 {
    120
}
fn loop_rounds() -> u32 {
    2
}
fn node_minutes() -> u64 {
    30
}
const MAX_ROUNDS: u32 = 10;
/// What a node names in `after` to start with the run.
pub const ENTRY: &str = "entry";
/// Why a node after a failed one didn't run.
pub const BLOCKED: &str = "a node it comes after failed";

/// What an agent node is there for; each role's result has its own shape (runner.rs).
#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Changes files.
    #[default]
    Coder,
    /// Reads and judges: approve or reject, with findings.
    Reviewer,
    /// Reads and writes a plan.
    Planner,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Access {
    ReadOnly,
    Edit,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Agent,
    Check,
    Checkpoint,
    Exit,
}

impl Node {
    pub fn kind(&self) -> Kind {
        match (&self.run, &self.ask, &self.exit) {
            (Some(_), _, _) => Kind::Check,
            (_, Some(_), _) => Kind::Checkpoint,
            (_, _, Some(_)) => Kind::Exit,
            _ => Kind::Agent,
        }
    }

    /// It changes files in the flow's folder.
    pub fn edits(&self) -> bool {
        self.kind() == Kind::Agent && self.access.unwrap_or(if self.role == Role::Coder { Access::Edit } else { Access::ReadOnly }) == Access::Edit
    }

    /// It's to be read-only: asked to be, or a reviewer or planner left at its default.
    pub fn read_only(&self) -> bool {
        self.kind() == Kind::Agent && !self.edits()
    }

    /// Its role as the flow names it: one of the user's ("security"), else the built-in one ("reviewer").
    pub fn role_label(&self) -> String {
        self.role_name.clone().unwrap_or_else(|| format!("{:?}", self.role).to_lowercase())
    }

    /// The nodes it waits for: where every link into it comes from (not the entry).
    pub fn befores(&self) -> impl Iterator<Item = &String> {
        self.after.iter().chain(&self.if_approved).chain(&self.if_rejected).chain(&self.route_from).filter(|b| *b != ENTRY)
    }

    /// It starts with the run (the entry links to it).
    pub fn starts(&self) -> bool {
        self.after.iter().any(|a| a == ENTRY)
    }

    /// Whether it runs, what it waits for being finished: a condition or a route into it holds, or it
    /// has neither (it comes after them, whatever they decided).
    fn wanted(&self, run: &Run) -> bool {
        let done = |b: &String| match &run.status[b] {
            Status::Done(v) => Some(*v),
            _ => None,
        };
        let plain = self.if_approved.is_empty() && self.if_rejected.is_empty() && self.route_from.is_empty();
        plain
            || self.if_approved.iter().any(|b| done(b).is_some_and(|v| v != Some(Verdict::Reject)))
            || self.if_rejected.iter().any(|b| done(b) == Some(Some(Verdict::Reject)))
            || self.route_from.iter().any(|b| done(b).is_some() && run.routes.get(b) == Some(&self.id))
    }
}

/// A flow file in an older format, brought up to date before it's read: a node's `when` becomes the
/// kind of its links (`when = "rejected"`: its `after` are `if_rejected`); in a flow that never names
/// the entry, the nodes linked from nothing start with the run.
pub fn upgrade(flow: &mut toml::Table) {
    let Some(nodes) = flow.get_mut("node").and_then(|n| n.as_array_mut()) else { return };
    let names_entry = |n: &toml::Value| n.get("after").and_then(|a| a.as_array()).is_some_and(|a| a.iter().any(|x| x.as_str() == Some(ENTRY)));
    let old = !nodes.iter().any(names_entry);
    for n in nodes.iter_mut().filter_map(|n| n.as_table_mut()) {
        if let Some(when) = n.remove("when").and_then(|w| w.as_str().map(String::from))
            && let Some(after) = n.remove("after")
        {
            n.insert(format!("if_{when}"), after);
        }
        let linked = ["after", "if_approved", "if_rejected", "route_from"].iter().any(|k| n.get(*k).and_then(|v| v.as_array()).is_some_and(|a| !a.is_empty()));
        if old && !linked && !n.contains_key("exit") {
            n.insert("after".into(), toml::Value::Array(vec![ENTRY.into()]));
        }
    }
}

impl Flow {
    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.iter().find(|n| n.id == id)
    }

    /// It edits while another node that edits may run (neither comes after the other, and they aren't
    /// two routes of one node, of which only one runs): it works in a worktree of its own, merged back
    /// when it's done.
    pub fn edits_beside(&self, id: &str) -> bool {
        let Some(n) = self.node(id).filter(|n| n.edits()) else { return false };
        let up = self.ancestors(id);
        let routes_of_one = |o: &Node| n.route_from.iter().any(|r| o.route_from.contains(r));
        self.nodes.iter().any(|o| o.id != n.id && o.edits() && !up.contains(&o.id) && !self.ancestors(&o.id).contains(id) && !routes_of_one(o))
    }

    /// The nodes `id` comes after, directly or not.
    pub fn ancestors(&self, id: &str) -> BTreeSet<String> {
        let mut seen = BTreeSet::new();
        let mut todo: Vec<&str> = self.node(id).map(|n| n.befores().map(String::as_str).collect()).unwrap_or_default();
        while let Some(a) = todo.pop() {
            if seen.insert(a.to_string()) {
                todo.extend(self.node(a).into_iter().flat_map(|n| n.befores().map(String::as_str)));
            }
        }
        seen
    }

    /// The nodes node `id` may route to (they name it in `route_from`).
    pub fn routes(&self, id: &str) -> Vec<&Node> {
        self.nodes.iter().filter(|n| n.route_from.iter().any(|r| r == id)).collect()
    }

    /// The nodes that come after one of `set`, directly or not, and aren't in it.
    fn below(&self, set: &BTreeSet<String>) -> BTreeSet<String> {
        self.nodes.iter().filter(|n| !set.contains(&n.id) && self.ancestors(&n.id).iter().any(|a| set.contains(a))).map(|n| n.id.clone()).collect()
    }

    /// The loop that ends at node `id`: its `again` nodes, `id`, and every node between them.
    pub fn body(&self, id: &str) -> BTreeSet<String> {
        let Some(end) = self.node(id) else { return BTreeSet::new() };
        let up = self.ancestors(id);
        let mut body: BTreeSet<String> = self.nodes.iter().filter(|n| up.contains(&n.id) && end.again.iter().any(|t| *t == n.id || self.ancestors(&n.id).contains(t))).map(|n| n.id.clone()).collect();
        body.insert(id.to_string());
        body
    }
}

/// What the checker knows of an agent: whether it takes a model, an effort, and can be made read-only.
#[derive(Clone, Copy, Debug)]
pub struct Can<'a> {
    pub id: &'a str,
    pub model: bool,
    pub effort: bool,
    pub read_only: bool,
}

/// Everything wrong with a flow; empty when it's fine to run. `agents`: the agents kaptn knows.
pub fn check(flow: &Flow, agents: &[Can]) -> Vec<String> {
    let mut bad = vec![];
    if flow.nodes.is_empty() {
        bad.push("the flow has no nodes".to_string());
    }
    let mut ids = BTreeSet::new();
    for n in &flow.nodes {
        if n.id.is_empty() || !n.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            bad.push(format!("node id {:?}: letters, digits, - and _ only", n.id));
        }
        if n.id == ENTRY {
            bad.push(format!("a node can't be called {ENTRY}: that's where the run starts"));
        }
        if !ids.insert(n.id.as_str()) {
            bad.push(format!("two nodes are called {}", n.id));
        }
    }
    for n in &flow.nodes {
        check_node(flow, n, agents, &mut bad);
    }
    if bad.is_empty() {
        check_graph(flow, &mut bad);
    }
    if !flow.nodes.is_empty() && !flow.nodes.iter().any(Node::starts) {
        bad.push(format!("nothing starts with the run: link the entry to a node (`after = [\"{ENTRY}\"]`)"));
    }
    bad
}

fn check_node(flow: &Flow, n: &Node, agents: &[Can], bad: &mut Vec<String>) {
    let id = &n.id;
    let kinds = [n.agent.is_some(), n.run.is_some(), n.ask.is_some(), n.exit.is_some()].iter().filter(|k| **k).count();
    if kinds != 1 {
        bad.push(format!("{id}: give it exactly one of agent (an agent node), run (a check), ask (a checkpoint) or exit"));
    }
    if n.kind() == Kind::Exit && (n.befores().next().is_none() || !n.again.is_empty() || n.pane.is_some()) {
        bad.push(format!("{id}: an exit comes after the nodes whose work it delivers, with no again or pane"));
    }
    if n.befores().next().is_none() && !n.starts() && n.kind() != Kind::Exit {
        bad.push(format!("{id}: nothing links to it (link it from the entry or a node)"));
    }
    if let Some(a) = n.agent.as_deref().filter(|a| !agents.iter().any(|c| c.id == *a)) {
        bad.push(format!("{id}: no agent {a:?} (there are: {})", agents.iter().map(|c| c.id).collect::<Vec<_>>().join(", ")));
    }
    check_settings(n, agents, bad);
    if n.kind() == Kind::Agent && n.task.trim().is_empty() && n.pane.is_none() {
        bad.push(format!("{id}: an agent node needs a task"));
    }
    for (what, list) in [("after", &n.after), ("if_approved", &n.if_approved), ("if_rejected", &n.if_rejected), ("route_from", &n.route_from), ("again", &n.again)] {
        for other in list.iter().filter(|o| flow.node(o).is_none() && !(what == "after" && *o == ENTRY)) {
            bad.push(format!("{id}: {what} names {other}, which isn't a node"));
        }
    }
    if n.befores().any(|b| b == id) {
        bad.push(format!("{id}: it can't come after itself"));
    }
    for r in n.route_from.iter().filter(|r| flow.node(r).is_some_and(|o| o.kind() != Kind::Agent)) {
        bad.push(format!("{id}: route_from names {r}, which isn't an agent node (an agent chooses its route)"));
    }
    if !n.again.is_empty() && !(1..=MAX_ROUNDS).contains(&n.rounds) {
        bad.push(format!("{id}: rounds must be 1 to {MAX_ROUNDS}"));
    }
    if let Some(p) = &n.pane {
        match flow.node(p) {
            None => bad.push(format!("{id}: pane names {p}, which isn't a node")),
            Some(o) if o.kind() != Kind::Agent || o.agent != n.agent || o.account != n.account => {
                bad.push(format!("{id}: it can carry on only in the pane of an agent node with its agent and account ({p} isn't)"))
            }
            Some(_) => {}
        }
    }
}

/// An agent node's model, effort and access: what its agent can take.
fn check_settings(n: &Node, agents: &[Can], bad: &mut Vec<String>) {
    let id = &n.id;
    if n.kind() != Kind::Agent {
        if n.model.is_some() || n.effort.is_some() || n.access.is_some() {
            bad.push(format!("{id}: model, effort and access are for agent nodes"));
        }
        return;
    }
    if let Some(p) = n.pane.as_ref().filter(|_| n.model.is_some() || n.effort.is_some() || n.access.is_some()) {
        bad.push(format!("{id}: it carries on in {p}'s pane, with its model, effort and access: set them on {p}"));
    }
    for v in [&n.model, &n.effort].into_iter().flatten() {
        // They go on the agent's command line (through cmd.exe on Windows): plain names only.
        if v.is_empty() || !v.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c)) {
            bad.push(format!("{id}: {v:?}: letters, digits and . _ : / - only"));
        }
    }
    let Some(c) = agents.iter().find(|c| Some(c.id) == n.agent.as_deref()) else { return };
    for (asked, can, what) in [(n.model.is_some(), c.model, "a model"), (n.effort.is_some(), c.effort, "an effort")] {
        if asked && !can {
            bad.push(format!("{id}: {} can't be given {what}", c.id));
        }
    }
    if n.access == Some(Access::ReadOnly) && !c.read_only {
        bad.push(format!("{id}: {} can't be made read-only (its agent TOML has no [read_only])", c.id));
    }
}

fn check_exit(flow: &Flow, bad: &mut Vec<String>) {
    let exits: Vec<&str> = flow.nodes.iter().filter(|n| n.kind() == Kind::Exit).map(|n| n.id.as_str()).collect();
    if exits.len() > 1 {
        bad.push(format!("a flow has one exit at most ({} are)", exits.join(", ")));
    }
    for n in flow.nodes.iter().filter(|n| n.befores().any(|a| exits.contains(&a.as_str()))) {
        bad.push(format!("{}: nothing comes after the exit", n.id));
    }
}

fn check_graph(flow: &Flow, bad: &mut Vec<String>) {
    check_exit(flow, bad);
    // Links must not go round in circles: loops are `again`, which have a round limit.
    let mut done: BTreeSet<&str> = BTreeSet::new();
    while done.len() < flow.nodes.len() {
        let ready: Vec<&str> = flow.nodes.iter().filter(|n| !done.contains(n.id.as_str()) && n.befores().all(|a| done.contains(a.as_str()))).map(|n| n.id.as_str()).collect();
        if ready.is_empty() {
            let stuck: Vec<_> = flow.nodes.iter().map(|n| n.id.as_str()).filter(|id| !done.contains(id)).collect();
            return bad.push(format!("these nodes wait for each other in a circle: {} (a loop is `again`, with a round limit)", stuck.join(", ")));
        }
        done.extend(ready);
    }
    for n in flow.nodes.iter().filter(|n| !n.again.is_empty()) {
        let up = flow.ancestors(&n.id);
        for t in n.again.iter().filter(|t| !up.contains(*t)) {
            bad.push(format!("{}: again names {t}, which it doesn't come after (a loop goes back to an earlier node)", n.id));
        }
    }
    for n in &flow.nodes {
        if let Some(p) = n.pane.as_ref().filter(|p| !flow.ancestors(&n.id).contains(*p)) {
            bad.push(format!("{}: it can carry on in {p}'s pane only after {p} (put {p} in its `after`, directly or not)", n.id));
        }
    }
    for (i, a) in flow.nodes.iter().enumerate().filter(|(_, n)| n.pane.is_some()) {
        for b in flow.nodes[i + 1..].iter().filter(|b| b.pane == a.pane) {
            if !flow.ancestors(&a.id).contains(&b.id) && !flow.ancestors(&b.id).contains(&a.id) {
                bad.push(format!("{} and {} could use {}'s pane at the same time; make one come after the other", a.id, b.id, a.pane.as_deref().unwrap_or("")));
            }
        }
    }
    // Nodes that edit at the same time work in worktrees of their own (runner.rs): a pane can't be
    // shared with one of them, since its conversation's folder is that worktree.
    for n in &flow.nodes {
        if let Some(p) = n.pane.as_ref().filter(|p| flow.edits_beside(&n.id) || flow.edits_beside(p)) {
            bad.push(format!("{}: it can't carry on in {p}'s pane: one of them edits beside another node, in a worktree of its own", n.id));
        }
    }
}

// ---- running one

/// What a finished node decided: a reviewer's or a checkpoint's verdict, a check passing (approve)
/// or not (reject). Coders and planners decide nothing (None).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Approve,
    Reject,
}

/// A run's log, one event per line in `.kaptn/runs/<run>/events.jsonl`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "e", rename_all = "snake_case")]
pub enum Event {
    /// A node started (an agent node in `pane`).
    Started { node: String, round: u32, pane: Option<u32> },
    /// A node finished: its verdict, and (a node with routes) the one it chose.
    Done {
        node: String,
        round: u32,
        verdict: Option<Verdict>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        route: Option<String>,
    },
    Skipped { node: String, round: u32 },
    Failed { node: String, round: u32, why: String },
    /// The loop ending at `node` goes round again: its nodes wait to run once more, as round `round`.
    Again { node: String, round: u32 },
    /// The run is over: every node done or skipped (`ok`), or something failed or ran out of time.
    Ended { ok: bool, why: String },
    /// The user raised the run's budget (no `node`), or a node's, to `tokens`.
    Budget {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        node: Option<String>,
        tokens: u64,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    Waiting,
    Running { pane: Option<u32> },
    Done(Option<Verdict>),
    Skipped,
    Failed(String),
}

impl Status {
    fn finished(&self) -> bool {
        matches!(self, Status::Done(_) | Status::Skipped | Status::Failed(_))
    }
}

/// A run's state, rebuilt from its log.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub status: BTreeMap<String, Status>,
    /// Each node's round: 1, then one more each time a loop takes it round.
    pub round: BTreeMap<String, u32>,
    /// The route each node with routes chose, this round.
    pub routes: BTreeMap<String, String>,
    pub ended: Option<(bool, String)>,
    /// The run's budget, and the nodes' (the flow's, as raised since).
    pub budget: Option<u64>,
    pub budgets: BTreeMap<String, u64>,
}

/// The state the events leave a run of `flow` in. The same function serves a live run (each new
/// event) and one brought back after a restart (its whole log), so both end in the same place.
pub fn replay(flow: &Flow, events: &[Event]) -> Run {
    let mut run = Run {
        status: flow.nodes.iter().map(|n| (n.id.clone(), Status::Waiting)).collect(),
        round: flow.nodes.iter().map(|n| (n.id.clone(), 1)).collect(),
        routes: BTreeMap::new(),
        ended: None,
        budget: flow.budget,
        budgets: flow.nodes.iter().filter_map(|n| Some((n.id.clone(), n.budget?))).collect(),
    };
    for e in events {
        apply(flow, &mut run, e);
    }
    run
}

pub fn apply(flow: &Flow, run: &mut Run, e: &Event) {
    let mut set = |node: &str, s: Status| drop(run.status.insert(node.to_string(), s));
    match e {
        Event::Started { node, pane, .. } => set(node, Status::Running { pane: *pane }),
        Event::Done { node, verdict, route, .. } => {
            set(node, Status::Done(*verdict));
            match route {
                Some(r) => drop(run.routes.insert(node.clone(), r.clone())),
                None => drop(run.routes.remove(node)),
            }
        }
        Event::Skipped { node, .. } => set(node, Status::Skipped),
        Event::Failed { node, why, .. } => set(node, Status::Failed(why.clone())),
        // The loop's nodes wait to run again, a round on; so do the nodes after them that finished
        // (another route of one of them, skipped this round, may be chosen the next).
        Event::Again { node, .. } => {
            let body = flow.body(node);
            let below: Vec<String> = flow.below(&body).into_iter().filter(|b| matches!(run.status[b], Status::Done(_) | Status::Skipped)).collect();
            for n in body.into_iter().chain(below) {
                // A round on for a node that ran; one skipped hasn't used its round yet.
                if matches!(run.status.insert(n.clone(), Status::Waiting), Some(Status::Done(_) | Status::Failed(_))) {
                    *run.round.entry(n.clone()).or_insert(1) += 1;
                }
                run.routes.remove(&n);
            }
        }
        Event::Ended { ok, why } => run.ended = Some((*ok, why.clone())),
        Event::Budget { node: None, tokens } => run.budget = Some(*tokens),
        Event::Budget { node: Some(n), tokens } => drop(run.budgets.insert(n.clone(), *tokens)),
    }
}

/// What happens next: one event to record (a node skipped, a loop going round, the run ending), or
/// the nodes to start now, or nothing (nodes are running: wait for them).
#[derive(Debug, PartialEq)]
pub enum Next {
    Record(Event),
    Start(Vec<String>),
    Wait,
}

/// The loop ending at `end` won't go round again: its rounds are out, its end node didn't run (or
/// won't: what it waits for is finished and failed, or none of its conditions or routes holds), or
/// it failed.
fn loop_over(run: &Run, end: &Node) -> bool {
    run.round[&end.id] >= end.rounds
        || match &run.status[&end.id] {
            Status::Skipped | Status::Failed(_) => true,
            Status::Waiting => end.befores().all(|b| run.status[b].finished()) && (end.befores().any(|b| matches!(run.status[b], Status::Failed(_))) || !end.wanted(run)),
            Status::Done(_) | Status::Running { .. } => false,
        }
}

/// The loops (by their end nodes) each loop waits for, directly or not: its end comes after a node
/// of the other (through any nodes), outside it.
fn loop_waits(flow: &Flow) -> BTreeMap<String, BTreeSet<String>> {
    let loops: Vec<(&Node, BTreeSet<String>)> = flow.nodes.iter().filter(|e| !e.again.is_empty()).map(|e| (e, flow.body(&e.id))).collect();
    let mut waits: BTreeMap<String, BTreeSet<String>> = loops
        .iter()
        .map(|(e, _)| (e.id.clone(), loops.iter().filter(|(_, b)| !b.contains(&e.id) && flow.ancestors(&e.id).iter().any(|x| b.contains(x))).map(|(o, _)| o.id.clone()).collect()))
        .collect();
    // Directly or not: until nothing more is added.
    loop {
        let before = waits.clone();
        for (e, w) in waits.iter_mut() {
            let more: BTreeSet<String> = w.iter().flat_map(|o| before[o].iter().cloned()).filter(|o| o != e).collect();
            w.extend(more);
        }
        if waits == before {
            return waits;
        }
    }
}

/// `n` comes after a node of a loop it isn't in, and that loop may still go round: it waits for the
/// loop's last round, so it sees what the loop ended with (not a round in the middle). Not for a
/// loop that waits for one of `n`'s own (directly or not): they'd wait for each other. That loop
/// going round takes `n` round again anyway.
fn waits_for_a_loop(flow: &Flow, run: &Run, n: &Node) -> bool {
    let waits = loop_waits(flow);
    let loops: Vec<(&Node, BTreeSet<String>)> = flow.nodes.iter().filter(|e| !e.again.is_empty()).map(|e| (e, flow.body(&e.id))).collect();
    let own: Vec<&str> = loops.iter().filter(|(_, b)| b.contains(&n.id)).map(|(e, _)| e.id.as_str()).collect();
    loops.iter().any(|(end, body)| {
        !body.contains(&n.id) && n.befores().any(|a| body.contains(a)) && !own.iter().any(|o| waits[&end.id].contains(*o) || *o == end.id) && !loop_over(run, end)
    })
}

pub fn next(flow: &Flow, run: &Run) -> Next {
    if run.ended.is_some() {
        return Next::Wait;
    }
    let round = |id: &str| run.round[id];
    let mut start = vec![];
    for n in flow.nodes.iter().filter(|n| run.status[&n.id] == Status::Waiting) {
        let before: Vec<&Status> = n.befores().map(|a| &run.status[a]).collect();
        if !before.iter().all(|s| s.finished()) || waits_for_a_loop(flow, run, n) {
            continue;
        }
        // After a node that failed (or couldn't run because one before it did): this one can't run.
        if before.iter().any(|s| matches!(s, Status::Failed(_))) {
            return Next::Record(Event::Failed { node: n.id.clone(), round: round(&n.id), why: BLOCKED.into() });
        }
        if !n.wanted(run) {
            return Next::Record(Event::Skipped { node: n.id.clone(), round: round(&n.id) });
        }
        start.push(n.id.clone());
    }
    if !start.is_empty() {
        return Next::Start(start);
    }
    // Nothing more can start: a loop goes round, once what's in it is finished and nothing after it
    // is running. (What comes after a loop, outside it, waits for it: see `waits_for_a_loop`.)
    for n in flow.nodes.iter().filter(|n| !n.again.is_empty()) {
        let body = flow.body(&n.id);
        let still = |b: &String| matches!(run.status[b], Status::Running { .. });
        if matches!(run.status[&n.id], Status::Done(_)) && round(&n.id) < n.rounds && body.iter().all(|b| run.status[b].finished()) && !flow.below(&body).iter().any(still) {
            return Next::Record(Event::Again { node: n.id.clone(), round: round(&n.id) + 1 });
        }
    }
    if run.status.values().any(|s| !s.finished()) {
        return Next::Wait;
    }
    // The run's failure, by the nodes that failed themselves (not the ones they kept from running).
    let failed: Vec<_> = run.status.iter().filter_map(|(id, s)| matches!(s, Status::Failed(w) if w != BLOCKED).then_some(id.as_str())).collect();
    let blocked = run.status.values().any(|s| matches!(s, Status::Failed(_)));
    // The exit's done rule: none of the nodes it comes after rejected.
    let exit = flow.nodes.iter().find(|n| n.kind() == Kind::Exit && run.status[&n.id] == Status::Done(Some(Verdict::Reject)));
    if let (Some(x), true) = (exit, failed.is_empty()) {
        let by: Vec<&str> = x.befores().filter(|a| run.status[*a] == Status::Done(Some(Verdict::Reject))).map(String::as_str).collect();
        return Next::Record(Event::Ended { ok: false, why: format!("the exit's rule wasn't met: {} rejected", by.join(", ")) });
    }
    // Its exit skipped (no route or condition into it held): it ended without delivering.
    if let (Some(x), true) = (flow.nodes.iter().find(|n| n.kind() == Kind::Exit && run.status[&n.id] == Status::Skipped), failed.is_empty()) {
        return Next::Record(Event::Ended { ok: false, why: format!("it didn't reach its exit, {}: nothing that leads to it chose it", x.id) });
    }
    let why = if failed.is_empty() { "every node done or skipped".to_string() } else { format!("failed: {}", failed.join(", ")) };
    Next::Record(Event::Ended { ok: !blocked, why })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const AGENTS: &[Can] = &[
        Can { id: "claude", model: true, effort: true, read_only: true },
        Can { id: "codex", model: true, effort: true, read_only: true },
        Can { id: "fake", model: false, effort: false, read_only: false },
    ];

    /// A flow as kaptn reads a file: upgraded first.
    fn parse(src: &str) -> Flow {
        let mut t: toml::Table = toml::from_str(src).unwrap();
        upgrade(&mut t);
        t.try_into().unwrap()
    }

    /// The built-in template: implement, two reviews in parallel, fix what they found, review again.
    pub const REVIEW: &str = include_str!("../../flows/review.toml");

    #[test]
    fn the_review_template_is_fine() {
        let f = parse(REVIEW);
        assert_eq!(check(&f, AGENTS), Vec::<String>::new());
        assert_eq!(f.body("fix"), ["fix", "review-claude", "review-codex", "tests"].map(String::from).into());
        let one = parse(include_str!("../../flows/review-one.toml"));
        assert_eq!(check(&one, AGENTS), Vec::<String>::new());
    }

    #[test]
    fn a_nodes_model_effort_and_access_are_what_its_agent_takes() {
        let flow = |extra: &str| parse(&format!("name = \"x\"\n[[node]]\nid = \"a\"\nagent = \"claude\"\ntask = \"t\"\n[[node]]\nid = \"b\"\n{extra}\n"));
        let ok = flow("agent = \"codex\"\nrole = \"reviewer\"\nafter = [\"a\"]\ntask = \"t\"\nmodel = \"gpt-5.6-luna\"\neffort = \"high\"\naccess = \"read-only\"");
        assert_eq!(check(&ok, AGENTS), Vec::<String>::new());
        assert!(ok.nodes[1].read_only() && !ok.nodes[0].read_only(), "a reviewer reads, a coder edits");
        let refused = |extra: &str, says: &str| {
            let bad = check(&flow(extra), AGENTS);
            assert!(bad.iter().any(|b| b.contains(says)), "{extra}: {bad:?}");
        };
        refused("agent = \"fake\"\nafter = [\"a\"]\ntask = \"t\"\naccess = \"read-only\"", "can't be made read-only");
        refused("agent = \"fake\"\nafter = [\"a\"]\ntask = \"t\"\nmodel = \"m\"", "can't be given a model");
        refused("run = \"true\"\nafter = [\"a\"]\neffort = \"high\"", "for agent nodes");
        refused("agent = \"claude\"\nafter = [\"a\"]\ntask = \"t\"\nmodel = \"opus & del\"", "letters, digits");
        refused("agent = \"claude\"\npane = \"a\"\nafter = [\"a\"]\ntask = \"t\"\neffort = \"max\"", "set them on a");
        // A node can't carry on in the pane of one that edits beside another (its worktree).
        refused("agent = \"claude\"\npane = \"a\"\nafter = [\"a\"]\ntask = \"t\"\n[[node]]\nid = \"c\"\nagent = \"claude\"\ntask = \"t\"", "in a worktree of its own");
    }

    #[test]
    fn an_exit_comes_last_and_its_rule_decides_the_run() {
        let src = "name = \"x\"\n[[node]]\nid = \"t\"\nrun = \"true\"\n[[node]]\nid = \"done\"\nexit = \"it\"\nafter = [\"t\"]\n";
        let f = parse(src);
        assert_eq!(check(&f, AGENTS), Vec::<String>::new());
        let after_exit = parse(&format!("{src}[[node]]\nid = \"more\"\nrun = \"true\"\nafter = [\"done\"]\n"));
        assert!(check(&after_exit, AGENTS).iter().any(|b| b.contains("nothing comes after the exit")));
        let alone = parse("name = \"x\"\n[[node]]\nid = \"done\"\nexit = \"it\"\n");
        assert!(check(&alone, AGENTS).iter().any(|b| b.contains("an exit comes after")));
        let run = |verdict| replay(&f, &[Event::Done { node: "t".into(), round: 1, verdict: Some(verdict), route: None }, Event::Done { node: "done".into(), round: 1, verdict: Some(verdict), route: None }]);
        assert_eq!(next(&f, &run(Verdict::Reject)), Next::Record(Event::Ended { ok: false, why: "the exit's rule wasn't met: t rejected".into() }));
        assert!(matches!(next(&f, &run(Verdict::Approve)), Next::Record(Event::Ended { ok: true, .. })));
    }

    #[test]
    fn graphs_that_might_not_end_are_refused() {
        let circle = parse("name='x'\n[[node]]\nid='a'\nagent='claude'\ntask='t'\nafter=['b']\n[[node]]\nid='b'\nrun='true'\nafter=['a']");
        assert!(check(&circle, AGENTS).iter().any(|p| p.contains("in a circle")));
        let forward = parse("name='x'\n[[node]]\nid='a'\nagent='claude'\ntask='t'\nagain=['b']\n[[node]]\nid='b'\nrun='true'\nafter=['a']");
        assert!(check(&forward, AGENTS).iter().any(|p| p.contains("doesn't come after")));
        let endless = parse("name='x'\n[[node]]\nid='a'\nrun='true'\n[[node]]\nid='b'\nrun='true'\nafter=['a']\nagain=['a']\nrounds=0");
        assert!(check(&endless, AGENTS).iter().any(|p| p.contains("rounds must be")));
        let both = parse("name='x'\n[[node]]\nid='a'\nagent='claude'\ntask='t'\n[[node]]\nid='b'\nagent='codex'\ntask='t'");
        assert!(check(&both, AGENTS).is_empty() && both.edits_beside("a"), "two coders at once: each in a worktree");
        let nobody = parse("name='x'\n[[node]]\nid='a'\nagent='gpt'\ntask='t'");
        assert!(check(&nobody, AGENTS).iter().any(|p| p.contains("no agent")));
    }

    type Outcome<'a> = &'a dyn Fn(&Node, u32) -> Option<Option<Verdict>>;

    /// A node finishing as `outcome` says. One with routes takes them in turn, a round each (the
    /// first in round 1, the second in round 2…).
    fn finish(flow: &Flow, id: &str, round: u32, outcome: Outcome) -> Event {
        let n = flow.node(id).unwrap();
        let routes = flow.routes(id);
        let route = (!routes.is_empty()).then(|| routes[(round as usize - 1) % routes.len()].id.clone());
        match outcome(n, round) {
            Some(verdict) => Event::Done { node: id.into(), round, verdict, route },
            None => Event::Failed { node: id.into(), round, why: "it crashed".into() },
        }
    }

    /// Runs `flow` to its end from `log` (empty: from the start), nodes finishing as `outcome` says:
    /// (node, round) → its verdict, or None for failing. A node still running in `log` finishes
    /// first, as a pane that outlived a restart would. Returns the whole log.
    fn simulate_from(flow: &Flow, mut log: Vec<Event>, outcome: Outcome) -> Vec<Event> {
        let mut run = replay(flow, &log);
        let running: Vec<String> = run.status.iter().filter(|(_, s)| matches!(s, Status::Running { .. })).map(|(id, _)| id.clone()).collect();
        for id in running {
            let e = finish(flow, &id, run.round[&id], outcome);
            apply(flow, &mut run, &e);
            log.push(e);
        }
        for _ in 0..10_000 {
            let events = match next(flow, &run) {
                Next::Record(e) => vec![e],
                Next::Start(ids) => ids.iter().flat_map(|id| [Event::Started { node: id.clone(), round: run.round[id], pane: None }, finish(flow, id, run.round[id], outcome)]).collect(),
                Next::Wait => break,
            };
            for e in events {
                apply(flow, &mut run, &e);
                log.push(e);
            }
        }
        log
    }

    fn simulate(flow: &Flow, outcome: Outcome) -> Vec<Event> {
        simulate_from(flow, vec![], outcome)
    }

    /// How many times each node started.
    fn starts(log: &[Event]) -> BTreeMap<String, usize> {
        let mut n = BTreeMap::new();
        for e in log {
            if let Event::Started { node, .. } = e {
                *n.entry(node.clone()).or_default() += 1;
            }
        }
        n
    }

    #[test]
    fn the_review_loop_goes_round_while_rejected_and_stops_at_its_limit() {
        let f = parse(REVIEW);
        let verdict = |rejects: u32| move |n: &Node, r: u32| Some((n.role == Role::Reviewer).then_some(if r <= rejects { Verdict::Reject } else { Verdict::Approve }));
        let fixes = |log: &[Event]| log.iter().filter(|e| matches!(e, Event::Started { node, .. } if node == "fix")).count();
        let approved = simulate(&f, &verdict(0));
        assert_eq!((fixes(&approved), approved.last()), (0, Some(&Event::Ended { ok: true, why: "every node done or skipped".into() })), "approved at once: no fix");
        assert_eq!(fixes(&simulate(&f, &verdict(1))), 1, "rejected once: one fix, then approved");
        assert_eq!(fixes(&simulate(&f, &verdict(9))), f.node("fix").unwrap().rounds as usize, "always rejected: as many fixes as rounds, no more");
        // A node after a loop's node, outside it, waits for the loop to end (it saw a middle round).
        let after = parse("name='x'\n[[node]]\nid='r'\nagent='claude'\nrole='reviewer'\ntask='t'\n[[node]]\nid='fix'\nagent='claude'\ntask='t'\nafter=['r']\nagain=['r']\nrounds=2\n[[node]]\nid='report'\nagent='claude'\nrole='planner'\ntask='t'\nafter=['r']\nwhen='approved'");
        let log = simulate(&after, &|n: &Node, r: u32| Some((n.role == Role::Reviewer).then_some(if r == 1 { Verdict::Reject } else { Verdict::Approve })));
        assert!(log.iter().any(|e| matches!(e, Event::Started { node, .. } if node == "report")), "the review approved in the end: the report runs");
        let crash = simulate(&f, &|n: &Node, _| (n.id != "implement").then_some(None));
        assert!(matches!(crash.last(), Some(Event::Ended { ok: false, .. })), "a failure ends the run");
        assert!(crash.iter().any(|e| matches!(e, Event::Failed { node, why, .. } if node == "review-codex" && why == BLOCKED)), "what comes after it doesn't run");
        // A node skipped by its `when` doesn't stop what comes after it.
        let f2 = parse("name='x'\n[[node]]\nid='r'\nagent='claude'\nrole='reviewer'\ntask='t'\n[[node]]\nid='fix'\nagent='claude'\ntask='t'\nafter=['r']\nwhen='rejected'\n[[node]]\nid='tests'\nrun='true'\nafter=['fix']");
        let log = simulate(&f2, &|n: &Node, _| Some((n.role == Role::Reviewer).then_some(Verdict::Approve)));
        assert!(log.iter().any(|e| matches!(e, Event::Started { node, .. } if node == "tests")), "tests run after a fix that wasn't needed");
    }

    #[test]
    fn a_node_routes_and_loops_back_to_it_share_it() {
        // The user's: a decider picks a coder; whichever ran goes back to it; then it ends the run.
        let f = parse("name='x'\n[[node]]\nid='decider'\nagent='claude'\nrole='planner'\ntask='t'\nafter=['entry']\n[[node]]\nid='claude'\nagent='claude'\ntask='t'\nroute_from=['decider']\nagain=['decider']\n[[node]]\nid='codex'\nagent='codex'\ntask='t'\nroute_from=['decider']\nagain=['decider']\n[[node]]\nid='done'\nexit='it'\nroute_from=['decider']");
        assert_eq!(check(&f, AGENTS), Vec::<String>::new());
        assert!(!f.edits_beside("claude"), "two routes of one node never run at once: no worktrees");
        // Round 1 it routes to claude, round 2 to codex, round 3 to the exit.
        let log = simulate(&f, &|_, _| Some(None));
        let ran = starts(&log);
        assert_eq!((ran["decider"], ran["claude"], ran["codex"], ran["done"]), (3, 1, 1, 1), "{log:?}");
        assert_eq!(log.last(), Some(&Event::Ended { ok: true, why: "every node done or skipped".into() }));
        // A decider that never picks the exit: the rounds run out, and the run says it didn't deliver.
        let stuck = parse("name='x'\n[[node]]\nid='decider'\nagent='claude'\nrole='planner'\ntask='t'\nafter=['entry']\n[[node]]\nid='coder'\nagent='claude'\ntask='t'\nroute_from=['decider']\nagain=['decider']\n[[node]]\nid='other'\nagent='codex'\ntask='t'\nroute_from=['decider']\n[[node]]\nid='done'\nexit='it'\nroute_from=['decider']");
        let log = simulate(&stuck, &|_, _| Some(None));
        assert!(matches!(log.last(), Some(Event::Ended { ok: false, why }) if why.contains("didn't reach its exit")), "{log:?}");
    }

    #[test]
    fn an_older_flow_reads_as_it_did() {
        let f = parse("name='x'\n[[node]]\nid='r'\nagent='claude'\nrole='reviewer'\ntask='t'\n[[node]]\nid='fix'\nagent='claude'\ntask='t'\nafter=['r']\nwhen='rejected'");
        assert_eq!((f.nodes[0].after.clone(), f.nodes[1].after.clone(), f.nodes[1].if_rejected.clone()), (vec![ENTRY.to_string()], vec![], vec!["r".to_string()]));
        let floating = parse("name='x'\n[[node]]\nid='a'\nagent='claude'\ntask='t'\nafter=['entry']\n[[node]]\nid='b'\nagent='claude'\ntask='t'");
        assert!(check(&floating, AGENTS).iter().any(|p| p.contains("b: nothing links to it")), "a flow that names the entry isn't an old one");
    }

    /// Random flows: a few nodes, each linked from some earlier ones (each link then, if approved,
    /// if rejected, or a route of an agent node), the ones linked from none starting with the run,
    /// and up to two loops, which may share nodes.
    fn flows() -> impl Strategy<Value = Flow> {
        (2..7usize).prop_flat_map(|n| {
            let nodes = proptest::collection::vec((proptest::bits::u8::masked(0x3f), any::<u16>(), 0..3u8), n);
            (nodes, proptest::collection::vec((0..n, 0..n), 2), 1..4u32)
        })
        .prop_map(|(spec, loops, rounds)| {
            let ids: Vec<String> = (0..spec.len()).map(|i| format!("n{i}")).collect();
            let agent = |j: usize| spec[j].2 != 0;
            let nodes = spec
                .iter()
                .enumerate()
                .map(|(i, (mask, kinds, kind))| {
                    let mut lists: [Vec<String>; 4] = Default::default();
                    for j in (0..i).filter(|j| mask & (1 << j) != 0) {
                        let k = (kinds >> (2 * j)) as usize & 3;
                        lists[if k == 3 && !agent(j) { 0 } else { k }].push(ids[j].clone());
                    }
                    let [mut after, if_approved, if_rejected, route_from] = lists;
                    if after.is_empty() && if_approved.is_empty() && if_rejected.is_empty() && route_from.is_empty() {
                        after.push(ENTRY.into());
                    }
                    Node {
                        id: ids[i].clone(),
                        agent: (*kind != 0).then(|| "fake".into()),
                        account: None,
                        role: if *kind == 1 { Role::Reviewer } else { Role::Planner },
                        role_name: None,
                        instructions: String::new(),
                        model: None,
                        effort: None,
                        access: None,
                        task: "t".into(),
                        run: (*kind == 0).then(|| "true".into()),
                        ask: None,
                        exit: None,
                        after,
                        if_approved,
                        if_rejected,
                        route_from,
                        again: vec![],
                        rounds,
                        pane: None,
                        minutes: 30,
                        budget: None,
                        at: None,
                    }
                })
                .collect();
            let mut f = Flow { name: "random".into(), description: String::new(), minutes: 60, budget: None, vars: BTreeMap::new(), input_file: None, nodes };
            for (end, back) in loops {
                if back < end && f.ancestors(&ids[end]).contains(&ids[back]) && !f.nodes[end].again.contains(&ids[back]) {
                    f.nodes[end].again.push(ids[back].clone());
                }
            }
            f
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(2000))]

        /// Every flow the checker accepts ends, whatever the nodes decide and route, with each node
        /// run at most once a round (and a loop going round only while its last node's rounds
        /// last); and a run rebuilt from any part of its log carries on exactly as the live one did
        /// (a restart changes nothing).
        #[test]
        fn every_checked_run_ends_and_replays_the_same(f in flows(), seed in any::<u64>()) {
            prop_assume!(check(&f, AGENTS).is_empty());
            let outcome = |n: &Node, r: u32| {
                let h = seed.wrapping_mul(31).wrapping_add(n.id.len() as u64 * 7 + r as u64 + n.id.as_bytes()[1] as u64) % 7;
                match h { 0 => None, 1 | 2 => Some(Some(Verdict::Reject)), _ => Some(Some(Verdict::Approve)) }
            };
            let log = simulate(&f, &outcome);
            prop_assert!(matches!(log.last(), Some(Event::Ended { .. })), "it ended: {log:?}");
            let limit = 1 + f.nodes.iter().filter(|l| !l.again.is_empty()).map(|l| l.rounds - 1).sum::<u32>();
            for n in &f.nodes {
                let starts = log.iter().filter(|e| matches!(e, Event::Started { node, .. } if *node == n.id)).count() as u32;
                prop_assert!(starts <= limit, "{} ran {starts} times, at most {limit}", n.id);
            }
            for l in f.nodes.iter().filter(|l| !l.again.is_empty()) {
                let rounds = log.iter().filter(|e| matches!(e, Event::Again { node, .. } if *node == l.id)).count() as u32;
                prop_assert!(rounds < l.rounds, "the loop ending at {} went round {rounds} times, its rounds {}", l.id, l.rounds);
            }
            let end = replay(&f, &log);
            for cut in 0..log.len() {
                // Stopped after `cut` events and brought back from its log: it ends the same way.
                let resumed = simulate_from(&f, log[..cut].to_vec(), &outcome);
                prop_assert_eq!(&replay(&f, &resumed).status, &end.status, "resumed after {} events", cut);
                prop_assert_eq!(starts(&resumed), starts(&log), "no node ran more or less for the restart");
                let mut stepwise = replay(&f, &[]);
                log[..cut].iter().for_each(|e| apply(&f, &mut stepwise, e));
                prop_assert_eq!(&replay(&f, &log[..cut]), &stepwise);
            }
        }
    }
}

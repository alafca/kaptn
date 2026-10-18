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
    /// The nodes it waits for, all of them. None: it starts with the run.
    #[serde(default)]
    pub after: Vec<String>,
    /// It runs only if the nodes it comes after rejected (any of them), or approved (none rejected).
    /// Otherwise it's skipped.
    pub when: Option<When>,
    /// Once it's done, these nodes (and those between them and it) run again: a loop, `rounds` times
    /// in all at most. It ends sooner when a node in it is skipped (its `when` doesn't hold).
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

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum When {
    Rejected,
    Approved,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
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
}

impl Flow {
    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.iter().find(|n| n.id == id)
    }

    /// It edits while another node that edits may run (neither comes after the other): it works in a
    /// worktree of its own, merged back when it's done.
    pub fn edits_beside(&self, id: &str) -> bool {
        let Some(n) = self.node(id).filter(|n| n.edits()) else { return false };
        let up = self.ancestors(id);
        self.nodes.iter().any(|o| o.id != n.id && o.edits() && !up.contains(&o.id) && !self.ancestors(&o.id).contains(id))
    }

    /// The nodes `id` comes after, directly or not.
    pub fn ancestors(&self, id: &str) -> BTreeSet<String> {
        let mut seen = BTreeSet::new();
        let mut todo: Vec<&str> = self.node(id).map(|n| n.after.iter().map(String::as_str).collect()).unwrap_or_default();
        while let Some(a) = todo.pop() {
            if seen.insert(a.to_string()) {
                todo.extend(self.node(a).into_iter().flat_map(|n| n.after.iter().map(String::as_str)));
            }
        }
        seen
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
    bad
}

fn check_node(flow: &Flow, n: &Node, agents: &[Can], bad: &mut Vec<String>) {
    let id = &n.id;
    let kinds = [n.agent.is_some(), n.run.is_some(), n.ask.is_some(), n.exit.is_some()].iter().filter(|k| **k).count();
    if kinds != 1 {
        bad.push(format!("{id}: give it exactly one of agent (an agent node), run (a check), ask (a checkpoint) or exit"));
    }
    if n.kind() == Kind::Exit && (n.after.is_empty() || n.when.is_some() || !n.again.is_empty() || n.pane.is_some()) {
        bad.push(format!("{id}: an exit comes after the nodes whose work it delivers (`after`), with no when, again or pane"));
    }
    if let Some(a) = n.agent.as_deref().filter(|a| !agents.iter().any(|c| c.id == *a)) {
        bad.push(format!("{id}: no agent {a:?} (there are: {})", agents.iter().map(|c| c.id).collect::<Vec<_>>().join(", ")));
    }
    check_settings(n, agents, bad);
    if n.kind() == Kind::Agent && n.task.trim().is_empty() && n.pane.is_none() {
        bad.push(format!("{id}: an agent node needs a task"));
    }
    for (what, list) in [("after", &n.after), ("again", &n.again)] {
        for other in list.iter().filter(|o| flow.node(o).is_none()) {
            bad.push(format!("{id}: {what} names {other}, which isn't a node"));
        }
    }
    if n.after.contains(id) {
        bad.push(format!("{id}: it can't come after itself"));
    }
    if n.when.is_some() && n.after.is_empty() {
        bad.push(format!("{id}: `when` needs `after` (it looks at what those nodes decided)"));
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
    for n in flow.nodes.iter().filter(|n| n.after.iter().any(|a| exits.contains(&a.as_str()))) {
        bad.push(format!("{}: nothing comes after the exit", n.id));
    }
}

fn check_graph(flow: &Flow, bad: &mut Vec<String>) {
    check_exit(flow, bad);
    // `after` must not go round in circles: loops are `again`, which have a round limit.
    let mut done: BTreeSet<&str> = BTreeSet::new();
    while done.len() < flow.nodes.len() {
        let ready: Vec<&str> = flow.nodes.iter().filter(|n| !done.contains(n.id.as_str()) && n.after.iter().all(|a| done.contains(a.as_str()))).map(|n| n.id.as_str()).collect();
        if ready.is_empty() {
            let stuck: Vec<_> = flow.nodes.iter().map(|n| n.id.as_str()).filter(|id| !done.contains(id)).collect();
            return bad.push(format!("these nodes wait for each other in a circle: {} (a loop is `again`, with a round limit)", stuck.join(", ")));
        }
        done.extend(ready);
    }
    let mut bodies: Vec<(String, BTreeSet<String>)> = vec![];
    for n in flow.nodes.iter().filter(|n| !n.again.is_empty()) {
        let up = flow.ancestors(&n.id);
        for t in n.again.iter().filter(|t| !up.contains(*t)) {
            bad.push(format!("{}: again names {t}, which it doesn't come after (a loop goes back to an earlier node)", n.id));
        }
        let body = flow.body(&n.id);
        if let Some((other, _)) = bodies.iter().find(|(_, b)| !b.is_disjoint(&body)) {
            bad.push(format!("the loops ending at {other} and {} overlap; loops can't share nodes", n.id));
        }
        bodies.push((n.id.clone(), body));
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
    Done { node: String, round: u32, verdict: Option<Verdict> },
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
    /// Each node's round: 1, then one more each time its loop goes round.
    pub round: BTreeMap<String, u32>,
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
        Event::Done { node, verdict, .. } => set(node, Status::Done(*verdict)),
        Event::Skipped { node, .. } => set(node, Status::Skipped),
        Event::Failed { node, why, .. } => set(node, Status::Failed(why.clone())),
        Event::Again { node, round } => {
            for n in flow.body(node) {
                run.status.insert(n.clone(), Status::Waiting);
                run.round.insert(n, *round);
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

/// `n` comes after a node of a loop it isn't in, and that loop may still go round: it waits for the
/// loop's last round, so it sees what the loop ended with (not a round in the middle).
fn waits_for_a_loop(flow: &Flow, run: &Run, n: &Node) -> bool {
    flow.nodes.iter().filter(|end| !end.again.is_empty()).any(|end| {
        let body = flow.body(&end.id);
        let over = match &run.status[&end.id] {
            Status::Done(_) => run.round[&end.id] >= end.rounds,
            Status::Skipped | Status::Failed(_) => true,
            _ => false,
        };
        !over && !body.contains(&n.id) && n.after.iter().any(|a| body.contains(a))
    })
}

pub fn next(flow: &Flow, run: &Run) -> Next {
    if run.ended.is_some() {
        return Next::Wait;
    }
    let round = |id: &str| run.round[id];
    // A loop goes round before anything after it may start.
    for n in flow.nodes.iter().filter(|n| !n.again.is_empty()) {
        if matches!(run.status[&n.id], Status::Done(_)) && round(&n.id) < n.rounds && flow.body(&n.id).iter().all(|b| run.status[b].finished()) {
            return Next::Record(Event::Again { node: n.id.clone(), round: round(&n.id) + 1 });
        }
    }
    let mut start = vec![];
    for n in flow.nodes.iter().filter(|n| run.status[&n.id] == Status::Waiting) {
        let before: Vec<&Status> = n.after.iter().map(|a| &run.status[a]).collect();
        if !before.iter().all(|s| s.finished()) || waits_for_a_loop(flow, run, n) {
            continue;
        }
        let rejected = before.iter().any(|s| **s == Status::Done(Some(Verdict::Reject)));
        // After a node that failed (or couldn't run because one before it did): this one can't run.
        let failed = before.iter().any(|s| matches!(s, Status::Failed(_)));
        let wanted = match n.when {
            None => true,
            Some(When::Rejected) => rejected,
            Some(When::Approved) => !rejected,
        };
        if failed {
            return Next::Record(Event::Failed { node: n.id.clone(), round: round(&n.id), why: BLOCKED.into() });
        }
        if !wanted {
            return Next::Record(Event::Skipped { node: n.id.clone(), round: round(&n.id) });
        }
        start.push(n.id.clone());
    }
    if !start.is_empty() {
        return Next::Start(start);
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
        let by: Vec<&str> = x.after.iter().filter(|a| run.status[*a] == Status::Done(Some(Verdict::Reject))).map(String::as_str).collect();
        return Next::Record(Event::Ended { ok: false, why: format!("the exit's rule wasn't met: {} rejected", by.join(", ")) });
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

    fn parse(src: &str) -> Flow {
        toml::from_str(src).unwrap()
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
        let run = |verdict| replay(&f, &[Event::Done { node: "t".into(), round: 1, verdict: Some(verdict) }, Event::Done { node: "done".into(), round: 1, verdict: Some(verdict) }]);
        assert_eq!(next(&f, &run(Verdict::Reject)), Next::Record(Event::Ended { ok: false, why: "the exit's rule wasn't met: t rejected".into() }));
        assert!(matches!(next(&f, &run(Verdict::Approve)), Next::Record(Event::Ended { ok: true, .. })));
    }

    #[test]
    fn graphs_that_might_not_end_are_refused() {
        let circle = parse("name='x'\n[[node]]\nid='a'\nagent='claude'\ntask='t'\nafter=['b']\n[[node]]\nid='b'\nrun='true'\nafter=['a']");
        assert!(check(&circle, AGENTS)[0].contains("in a circle"));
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

    fn finish(id: &str, round: u32, n: &Node, outcome: Outcome) -> Event {
        match outcome(n, round) {
            Some(verdict) => Event::Done { node: id.into(), round, verdict },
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
            let e = finish(&id, run.round[&id], flow.node(&id).unwrap(), outcome);
            apply(flow, &mut run, &e);
            log.push(e);
        }
        for _ in 0..10_000 {
            let events = match next(flow, &run) {
                Next::Record(e) => vec![e],
                Next::Start(ids) => ids.iter().flat_map(|id| [Event::Started { node: id.clone(), round: run.round[id], pane: None }, finish(id, run.round[id], flow.node(id).unwrap(), outcome)]).collect(),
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

    /// Random flows: a few nodes, each after some earlier ones, maybe a `when`, and maybe one loop.
    fn flows() -> impl Strategy<Value = Flow> {
        (2..7usize).prop_flat_map(|n| {
            let nodes = proptest::collection::vec((proptest::bits::u8::masked(0x3f), 0..3u8, 0..3u8), n);
            (nodes, 0..n, 0..n, 1..4u32)
        })
        .prop_map(|(spec, end, back, rounds)| {
            let ids: Vec<String> = (0..spec.len()).map(|i| format!("n{i}")).collect();
            let nodes = spec
                .iter()
                .enumerate()
                .map(|(i, (mask, when, kind))| Node {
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
                    after: (0..i).filter(|j| mask & (1 << j) != 0).map(|j| ids[j].clone()).collect(),
                    when: [None, Some(When::Rejected), Some(When::Approved)][*when as usize].filter(|_| mask & ((1 << i) - 1) != 0),
                    again: vec![],
                    rounds,
                    pane: None,
                    minutes: 30,
                    budget: None,
                    at: None,
                })
                .collect();
            let mut f = Flow { name: "random".into(), description: String::new(), minutes: 60, budget: None, vars: BTreeMap::new(), input_file: None, nodes };
            if back < end && f.ancestors(&ids[end]).contains(&ids[back]) {
                f.nodes[end].again = vec![ids[back].clone()];
            }
            f
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(2000))]

        /// Every flow the checker accepts ends, whatever the nodes decide, with each node run at most
        /// its loop's rounds; and a run rebuilt from any part of its log carries on exactly as the
        /// live one did (a restart changes nothing).
        #[test]
        fn every_checked_run_ends_and_replays_the_same(f in flows(), seed in any::<u64>()) {
            prop_assume!(check(&f, AGENTS).is_empty());
            let outcome = |n: &Node, r: u32| {
                let h = seed.wrapping_mul(31).wrapping_add(n.id.len() as u64 * 7 + r as u64 + n.id.as_bytes()[1] as u64) % 7;
                match h { 0 => None, 1 | 2 => Some(Some(Verdict::Reject)), _ => Some(Some(Verdict::Approve)) }
            };
            let log = simulate(&f, &outcome);
            prop_assert!(matches!(log.last(), Some(Event::Ended { .. })), "it ended: {log:?}");
            for n in &f.nodes {
                let starts = log.iter().filter(|e| matches!(e, Event::Started { node, .. } if *node == n.id)).count() as u32;
                let limit = f.nodes.iter().find(|l| !l.again.is_empty() && f.body(&l.id).contains(&n.id)).map_or(1, |l| l.rounds);
                prop_assert!(starts <= limit, "{} ran {starts} times, at most {limit}", n.id);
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

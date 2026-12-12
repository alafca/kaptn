//! The layout: workspaces → tabs → a binary split tree of panes (`app/src/layout.ts` has the same
//! shape and the edits a window makes). The daemon owns it: windows send whole layouts stamped with
//! the revision they edited (`set`), and the daemon itself places panes `kaptn pane` starts, drops
//! panes that end, and moves a workspace's folder after a `cd` in its focused pane.
use crate::engine::St;
use crate::protocol::Msg;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(untagged)]
pub enum Node {
    Pane { pane: u32 },
    Split { dir: Dir, ratio: f64, a: Box<Node>, b: Box<Node> },
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Dir {
    /// Side by side.
    Row,
    Col,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Tab {
    pub id: String,
    /// Set only when the user renamed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub root: Option<Node>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Workspace {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Where its new panes start.
    pub path: String,
    pub tabs: Vec<Tab>,
    /// The active tab.
    pub tab: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Layout {
    pub workspaces: Vec<Workspace>,
    /// The active workspace.
    pub workspace: String,
    /// Pane names the user gave, by pane id.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub names: BTreeMap<String, String>,
    /// Leaves that are the window's own views, not panes (an orchestrator: the flow editor), by id
    /// (from the panes' counter, so a leaf is a leaf): what each shows, the window's to say.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub views: BTreeMap<String, serde_json::Value>,
    /// The flow factory's draft (the flow being made there), the window's to say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub factory: Option<serde_json::Value>,
}

/// The layout and its revision: each change makes a new one, and a window's edit counts only if it
/// was made on the latest.
pub struct Current {
    pub layout: Layout,
    pub rev: u64,
}

pub fn path() -> PathBuf {
    crate::state_dir().join("layout.json")
}

fn uid() -> String {
    crate::lifecycle::secret()[..8].to_string()
}

fn new_workspace(path: &str) -> Workspace {
    let tab = uid();
    Workspace { id: uid(), name: None, path: path.into(), tabs: vec![Tab { id: tab.clone(), name: None, root: None, focus: None }], tab }
}

impl Node {
    pub fn leaves(&self) -> Vec<u32> {
        match self {
            Node::Pane { pane } => vec![*pane],
            Node::Split { a, b, .. } => [a.leaves(), b.leaves()].concat(),
        }
    }

    /// Without leaf `pane`; its sibling takes the parent's place.
    fn remove(self, pane: u32) -> Option<Node> {
        match self {
            Node::Pane { pane: p } => (p != pane).then_some(self),
            Node::Split { dir, ratio, a, b } => match (a.remove(pane), b.remove(pane)) {
                (Some(a), Some(b)) => Some(Node::Split { dir, ratio, a: Box::new(a), b: Box::new(b) }),
                (one, other) => one.or(other),
            },
        }
    }

    /// Leaf `old` is `new` now.
    fn rename(self, old: u32, new: u32) -> Node {
        match self {
            Node::Pane { pane } if pane == old => Node::Pane { pane: new },
            Node::Pane { .. } => self,
            Node::Split { dir, ratio, a, b } => Node::Split { dir, ratio, a: Box::new(a.rename(old, new)), b: Box::new(b.rename(old, new)) },
        }
    }

    /// Leaf `target` becomes a side-by-side split of it and `pane`.
    fn split(self, target: u32, pane: u32) -> Node {
        match self {
            Node::Pane { pane: p } if p == target => Node::Split { dir: Dir::Row, ratio: 0.5, a: Box::new(self), b: Box::new(Node::Pane { pane }) },
            Node::Pane { .. } => self,
            Node::Split { dir, ratio, a, b } => Node::Split { dir, ratio, a: Box::new(a.split(target, pane)), b: Box::new(b.split(target, pane)) },
        }
    }
}

impl Tab {
    fn leaves(&self) -> Vec<u32> {
        self.root.as_ref().map(Node::leaves).unwrap_or_default()
    }

    /// Keeps only the panes `keep` says; focus moves to one still there.
    fn retain(&mut self, keep: &dyn Fn(u32) -> bool) {
        for p in self.leaves().into_iter().filter(|&p| !keep(p)) {
            self.root = self.root.take().and_then(|r| r.remove(p));
        }
        let left = self.leaves();
        if !self.focus.is_some_and(|f| left.contains(&f)) {
            self.focus = left.first().copied();
        }
    }
}

impl Layout {
    pub fn panes(&self) -> Vec<u32> {
        self.workspaces.iter().flat_map(|w| w.tabs.iter().flat_map(Tab::leaves)).collect()
    }

    /// Pane (or view) `id` gone, and the views tied to it (its Changes and Files panes) with it.
    /// Whether any of them was in a tab.
    pub fn drop_with_tied(&mut self, id: u32) -> bool {
        let gone: Vec<u32> = std::iter::once(id).chain(self.views.iter().filter(|(_, v)| tied(v) == Some(id)).filter_map(|(k, _)| k.parse().ok())).collect();
        let had = self.panes().iter().any(|p| gone.contains(p));
        self.retain(&|p| !gone.contains(&p));
        for g in &gone[1..] {
            self.views.remove(&g.to_string());
            self.names.remove(&g.to_string());
        }
        had
    }

    fn retain(&mut self, keep: &dyn Fn(u32) -> bool) {
        self.workspaces.iter_mut().flat_map(|w| w.tabs.iter_mut()).for_each(|t| t.retain(keep));
    }

    /// The tab pane `id` is alone in, closed (a workspace keeps one tab: there it's emptied after).
    fn drop_tabs_of(&mut self, id: u32) {
        for w in &mut self.workspaces {
            let alone = |t: &Tab| t.leaves() == [id];
            if w.tabs.len() > 1 {
                let Some(i) = w.tabs.iter().position(alone) else { continue };
                let gone = w.tabs.remove(i);
                if w.tab == gone.id {
                    w.tab = w.tabs[i.min(w.tabs.len() - 1)].id.clone();
                }
            }
        }
    }

    /// A pane started by `kaptn pane spawn`: in a new tab of the workspace on its folder `cwd` when
    /// `near` (the pane that asked) is in none on it; else beside `near` wherever that is, else (or
    /// with `tab`) in a new tab of `near`'s workspace, or the one for `cwd`, or the active one. Focus
    /// stays where it is.
    fn place_new(&mut self, id: u32, near: Option<u32>, tab: bool, cwd: Option<&str>) {
        if self.panes().contains(&id) {
            return;
        }
        let dir = cwd.map(std::path::Path::new);
        let mine = near.and_then(|n| self.workspace_for(Some(n), None));
        let theirs = mine.filter(|&m| !self.workspaces[m].on(dir)).and_then(|_| self.workspace_for(None, dir));
        let holds = |t: &Tab| near.is_some_and(|n| t.leaves().contains(&n));
        if !tab
            && theirs.is_none()
            && let Some(t) = self.workspaces.iter_mut().flat_map(|w| w.tabs.iter_mut()).find(|t| holds(t))
        {
            t.root = t.root.take().map(|r| r.split(near.unwrap(), id));
            return;
        }
        let new = Tab { id: uid(), name: None, root: Some(Node::Pane { pane: id }), focus: Some(id) };
        let active = self.workspace.clone();
        let w = theirs.or_else(|| self.workspace_for(near, dir)).or_else(|| self.workspaces.iter().position(|w| w.id == active));
        if let Some(w) = w {
            self.workspaces[w].tabs.push(new);
        }
    }

    /// Pane `id` called `name` (none, or blank: as it was); whether that changed anything.
    fn set_name(&mut self, id: u32, name: Option<&str>) -> bool {
        let Some(n) = name.map(str::trim).filter(|n| !n.is_empty()) else { return false };
        self.names.insert(id.to_string(), n.into()) != Some(n.into())
    }

    /// The workspace pane `pane` is in, else the one on folder `dir`.
    fn workspace_for(&self, pane: Option<u32>, dir: Option<&std::path::Path>) -> Option<usize> {
        let ws = &self.workspaces;
        let holds = |w: &Workspace| pane.is_some_and(|p| w.tabs.iter().any(|t| t.leaves().contains(&p)));
        ws.iter().position(holds).or_else(|| ws.iter().position(|w| w.on(dir)))
    }

    /// A `cd` in a workspace's focused pane moves the workspace's folder (where new panes start).
    fn follow_cd(&mut self, pane: u32, cwd: &str) -> bool {
        let mut moved = false;
        for w in &mut self.workspaces {
            let focus = w.tabs.iter().find(|t| t.id == w.tab).or(w.tabs.first()).and_then(|t| t.focus);
            if focus == Some(pane) && w.path != cwd {
                w.path = cwd.into();
                moved = true;
            }
        }
        moved
    }

    /// A valid layout over the panes that are alive: gone ones dropped (and a tab they leave empty,
    /// with their names), ones it doesn't hold (from an older layout, or none) placed, at least one
    /// workspace, an active workspace and tab (the one it had, still there).
    /// `apart`: live panes that get no tab of their own (a Captain chat's agents: they're its).
    pub fn fit(raw: Option<Layout>, alive: &[u32], apart: &[u32]) -> Layout {
        let mut l = raw.filter(|l| !l.workspaces.is_empty()).unwrap_or_else(|| {
            let w = new_workspace("");
            Layout { workspace: w.id.clone(), workspaces: vec![w], names: BTreeMap::new(), views: BTreeMap::new(), factory: None }
        });
        // A view's id is a pane's now (a closed view's state outlived it): the pane's leaf it is.
        l.views.retain(|k, _| k.parse().is_ok_and(|v: u32| !alive.contains(&v)));
        // A view tied to a pane (a Changes or Files pane) whose pane is gone goes with it: told
        // once the views no tab holds are gone (one tied to such a view goes too).
        let shown = l.panes();
        l.views.retain(|k, _| k.parse().is_ok_and(|v| shown.contains(&v)));
        let viewed: Vec<String> = l.views.keys().cloned().collect();
        l.views.retain(|_, v| tied(v).is_none_or(|p| alive.contains(&p) || viewed.contains(&p.to_string())));
        let views: Vec<u32> = l.views.keys().filter_map(|k| k.parse().ok()).collect();
        let held: Vec<String> = l.workspaces.iter().flat_map(|w| &w.tabs).filter(|t| t.root.is_some()).map(|t| t.id.clone()).collect();
        l.retain(&|p| alive.contains(&p) || views.contains(&p));
        for w in &mut l.workspaces {
            w.tabs.retain(|t| t.root.is_some() || !held.contains(&t.id));
        }
        let leaves = l.panes();
        l.views.retain(|k, _| k.parse().is_ok_and(|v| leaves.contains(&v)));
        l.names.retain(|k, _| k.parse().is_ok_and(|v| leaves.contains(&v) || alive.contains(&v)));
        if !l.workspaces.iter().any(|w| w.id == l.workspace) {
            l.workspace = l.workspaces[0].id.clone();
        }
        for w in &mut l.workspaces {
            if w.tabs.is_empty() {
                *w = Workspace { id: w.id.clone(), name: w.name.take(), ..new_workspace(&w.path) };
            }
            if !w.tabs.iter().any(|t| t.id == w.tab) {
                w.tab = w.tabs[0].id.clone();
            }
        }
        for &p in alive.iter().filter(|p| !apart.contains(p)) {
            l.place_new(p, None, false, None);
        }
        l
    }
}

/// Writes `layout.json` (under the layout's lock, so the file is the latest).
// ponytail: a small write wherever the change happens (a window's task, a pane's thread).
fn store(cur: &Current) {
    if let Err(e) = crate::files::write_atomic(&path(), &serde_json::to_vec(&cur.layout).unwrap()) {
        eprintln!("saving the layout: {e}");
    }
}

/// Each workspace's id and folder (`notes::follow` tells those closed and opened by them).
fn folders(l: &Layout) -> Vec<(String, String)> {
    l.workspaces.iter().map(|w| (w.id.clone(), w.path.clone())).collect()
}

/// Changes the layout; if `f` changed anything, a new revision goes to every window, and to disk
/// when `keep`.
fn change(st: &St, keep: bool, f: impl FnOnce(&mut Layout) -> bool) {
    let mut cur = st.layout.lock().unwrap();
    let before = folders(&cur.layout);
    if !f(&mut cur.layout) {
        return;
    }
    crate::notes::follow(st, &before, &cur.layout.workspaces);
    cur.rev += 1;
    if keep {
        store(&cur);
    }
    st.emit(0, &Msg::Layout { layout: cur.layout.clone(), rev: cur.rev });
}

/// A window's edit, made on revision `rev`. Taken if that's still the latest: then the window that
/// sent it already has it, and the others get it. Otherwise refused, with the latest layout, for the
/// window to redo its edit on.
pub fn set(st: &St, layout: Layout, rev: u64, from: u64) -> Msg {
    let mut cur = st.layout.lock().unwrap();
    if rev != cur.rev {
        return Msg::Layout { layout: cur.layout.clone(), rev: cur.rev };
    }
    crate::notes::follow(st, &folders(&cur.layout), &layout.workspaces);
    (cur.layout, cur.rev) = (layout, rev + 1);
    store(&cur);
    st.emit(from, &Msg::Layout { layout: cur.layout.clone(), rev: cur.rev });
    Msg::Laid { rev: cur.rev }
}

/// Pane `id`'s name in the layout, if it was given one.
pub fn name_of(st: &St, id: u32) -> Option<String> {
    st.layout.lock().unwrap().layout.names.get(&id.to_string()).cloned()
}

/// `name`: what the window calls it (`kaptn pane spawn --name`).
pub fn place_new(st: &St, id: u32, near: Option<u32>, tab: bool, name: Option<&str>, cwd: Option<&str>) {
    change(st, true, |l| {
        let before = l.panes().len();
        l.place_new(id, near, tab, cwd);
        let named = l.set_name(id, name);
        l.panes().len() != before || named
    });
}

/// A pane placed nowhere (a Captain chat's agent) still gets its `name`.
pub fn name(st: &St, id: u32, name: Option<&str>) {
    change(st, true, |l| l.set_name(id, name));
}

/// Pane `new` takes `old`'s place, focus and name (the same conversation, in another account: switch.rs).
pub fn replace(st: &St, old: u32, new: u32) {
    change(st, true, |l| {
        if !l.panes().contains(&old) {
            l.place_new(new, None, false, None);
        }
        for t in l.workspaces.iter_mut().flat_map(|w| w.tabs.iter_mut()) {
            t.root = t.root.take().map(|r| r.rename(old, new));
            t.focus = t.focus.map(|f| if f == old { new } else { f });
        }
        if let Some(n) = l.names.remove(&old.to_string()) {
            l.names.insert(new.to_string(), n);
        }
        true
    });
}

/// The workspace for folder `path`: the one there is, else a new one (named `name`), not switched to.
pub fn open_workspace(st: &St, path: &str, name: Option<&str>) -> String {
    let mut id = String::new();
    change(st, true, |l| {
        if let Some(w) = l.workspaces.iter().find(|w| crate::sessions::same_dir(std::path::Path::new(&w.path), std::path::Path::new(path))) {
            id = w.id.clone();
            return false;
        }
        let mut w = new_workspace(path);
        w.name = name.map(str::trim).filter(|n| !n.is_empty()).map(String::from);
        id = w.id.clone();
        l.workspaces.push(w);
        true
    });
    id
}

/// The workspace pane `id` is in, else the one on folder `dir`: its id, and its name as the window
/// shows it.
pub fn workspace_of(st: &St, id: Option<u32>, dir: &std::path::Path) -> Option<(String, String)> {
    let l = &st.layout.lock().unwrap().layout;
    let w = &l.workspaces[l.workspace_for(id, Some(dir))?];
    Some((w.id.clone(), w.display_name()))
}

impl Workspace {
    /// Its name as the window shows it: the one given, else its folder's.
    pub fn display_name(&self) -> String {
        let folder = std::path::Path::new(&self.path).file_name().map(|n| n.to_string_lossy().into_owned());
        self.name.clone().or(folder).unwrap_or_else(|| "Scratch".into())
    }

    /// Whether it's on folder `dir` (a Scratch one is on none).
    fn on(&self, dir: Option<&std::path::Path>) -> bool {
        dir.is_some_and(|d| !self.path.is_empty() && crate::sessions::same_dir(std::path::Path::new(&self.path), d))
    }
}

/// The pane a view is tied to (a Changes or Files pane's `pane`), if it's one of those.
fn tied(v: &serde_json::Value) -> Option<u32> {
    let side = matches!(v["kind"].as_str(), Some("changes" | "files"));
    v["pane"].as_u64().filter(|_| side).and_then(|p| u32::try_from(p).ok())
}

/// An id for a new view: the window that asked records what it shows (`views`) as it places it, in
/// one edit of the layout, as it places the panes it starts.
pub fn view_id(st: &St) -> u32 {
    st.next_id.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// Closes view `id`, if it is one.
pub fn remove_view(st: &St, id: u32) -> bool {
    let mut gone = false;
    change(st, true, |l| {
        gone = l.views.remove(&id.to_string()).is_some();
        if gone {
            l.drop_with_tied(id);
            l.names.remove(&id.to_string());
        }
        gone
    });
    gone
}

/// The highest view id, so ids handed out after a restart don't repeat it.
pub fn max_view(st: &St) -> Option<u32> {
    st.layout.lock().unwrap().layout.views.keys().filter_map(|k| k.parse().ok()).max()
}

/// A pane ended. `keep`: written to disk now (the user closed it); otherwise only in memory until
/// `persist` (it ended on its own, maybe because the machine is shutting down: then the saved layout
/// still has it when the panes come back).
pub fn drop_pane(st: &St, id: u32, keep: bool) {
    change(st, keep, |l| {
        let had = l.drop_with_tied(id);
        // Closed for good: the name the user gave it goes too (a later pane may get its id).
        had | (keep && l.names.remove(&id.to_string()).is_some())
    });
}

/// Pane `id` is being closed from outside a window (`kaptn pane close`, the Captain): the tab it's
/// alone in goes with it. (A window closing its own keeps the tab, empty, as the user left it.)
pub fn close_tab_of(st: &St, id: u32) {
    change(st, true, |l| {
        let before = l.workspaces.iter().map(|w| w.tabs.len()).sum::<usize>();
        l.drop_tabs_of(id);
        l.workspaces.iter().map(|w| w.tabs.len()).sum::<usize>() != before
    });
}

pub fn persist(st: &St) {
    store(&st.layout.lock().unwrap());
}

pub fn follow_cd(st: &St, pane: u32, cwd: &str) {
    change(st, true, |l| l.follow_cd(pane, cwd));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leaf(pane: u32) -> Node {
        Node::Pane { pane }
    }

    #[test]
    fn panes_come_and_go() {
        let mut l = Layout::fit(None, &[], &[]);
        assert_eq!((l.workspaces.len(), l.panes()), (1, vec![]), "a fresh start: one empty workspace");
        l.place_new(1, None, false, None);
        l.place_new(2, Some(1), false, None);
        l.place_new(2, Some(1), false, None);
        l.place_new(3, Some(1), true, None);
        assert_eq!(l.panes(), vec![1, 2, 3], "beside the pane that asked, once; with tab, in a tab of its own");
        assert_eq!(l.workspaces[0].tabs.last().unwrap().root, Some(leaf(3)));
        l.retain(&|p| p != 3);
        let tab = l.workspaces[0].tabs.iter().find(|t| t.root.is_some()).unwrap();
        assert_eq!(tab.root, Some(Node::Split { dir: Dir::Row, ratio: 0.5, a: Box::new(leaf(1)), b: Box::new(leaf(2)) }));
        l.retain(&|p| p != 1);
        let tab = l.workspaces[0].tabs.iter().find(|t| t.root.is_some()).unwrap();
        assert_eq!((tab.root.clone(), tab.focus), (Some(leaf(2)), Some(2)), "the sibling takes its place, and the focus");
        let back = Layout::fit(Some(l.clone()), &[2, 5], &[]);
        // A Captain chat's agent, back after a restart: still in no workspace, its name kept.
        let mut named = l.clone();
        named.names.insert("7".into(), "helper".into());
        let apart = Layout::fit(Some(named), &[2, 7], &[7]);
        assert!(!apart.panes().contains(&7) && apart.names.get("7").is_some_and(|n| n == "helper"));
        assert_eq!(back.panes(), vec![2, 5], "a pane the layout lacked gets a tab");
        assert!(Layout::fit(Some(l.clone()), &[], &[]).panes().is_empty());
        // A view is a leaf the daemon keeps, pane or not; one no tab holds goes.
        let mut v = l.clone();
        v.place_new(9, None, true, None);
        v.views.insert("9".into(), serde_json::json!({"kind": "flow"}));
        v.views.insert("40".into(), serde_json::json!({"kind": "flow"}));
        let kept = Layout::fit(Some(v), &[2], &[]);
        assert_eq!((kept.panes(), kept.views.keys().cloned().collect::<Vec<_>>()), (vec![2, 9], vec!["9".to_string()]));
    }

    #[test]
    fn a_side_view_goes_with_its_pane() {
        let mut l = Layout::fit(None, &[], &[]);
        l.place_new(5, None, false, None);
        l.place_new(7, Some(5), false, None);
        l.place_new(8, Some(5), false, None);
        l.views.insert("7".into(), serde_json::json!({"kind": "changes", "pane": 5}));
        l.views.insert("8".into(), serde_json::json!({"kind": "flow"}));
        // Its pane alive: kept (after a restart too).
        let mut kept = Layout::fit(Some(l.clone()), &[5], &[]).panes();
        kept.sort_unstable();
        assert_eq!(kept, vec![5, 7, 8]);
        // Its pane gone (it ended while kaptn was down): the view goes, the flow pane stays.
        let back = Layout::fit(Some(l.clone()), &[], &[]);
        assert_eq!((back.panes(), back.views.keys().cloned().collect::<Vec<_>>()), (vec![8], vec!["8".to_string()]));
        // Its pane closed: it goes along.
        assert!(l.drop_with_tied(5));
        assert_eq!((l.panes(), l.views.keys().cloned().collect::<Vec<_>>()), (vec![8], vec!["8".to_string()]));
    }

    #[test]
    fn a_pane_closed_for_good_takes_its_own_tab_along() {
        let mut l = Layout::fit(None, &[], &[]);
        l.place_new(1, None, false, None);
        l.place_new(2, None, true, None);
        l.place_new(3, None, true, None);
        l.place_new(4, Some(3), false, None);
        let w = &mut l.workspaces[0];
        let at = |w: &Workspace, p: u32| w.tabs.iter().position(|t| t.leaves().contains(&p)).unwrap();
        let (shown, after) = (w.tabs[at(w, 2)].id.clone(), w.tabs[at(w, 3)].id.clone());
        w.tab = shown.clone(); // pane 2's, shown
        let before: Vec<Vec<u32>> = w.tabs.iter().map(Tab::leaves).filter(|t| t != &[2]).collect();
        l.drop_tabs_of(2);
        l.retain(&|p| p != 2);
        let w = &l.workspaces[0];
        assert_eq!(w.tabs.iter().map(Tab::leaves).collect::<Vec<_>>(), before, "its tab gone, the others as they were");
        assert!(w.tab != shown && w.tab == after, "the next tab shown");
        let n = l.workspaces[0].tabs.len();
        l.drop_tabs_of(3);
        assert_eq!(l.workspaces[0].tabs.len(), n, "not a tab it shares");
        let mut one = Layout::fit(None, &[], &[]);
        one.workspaces[0].tabs[0].root = Some(leaf(5)); // its only tab
        one.drop_tabs_of(5);
        assert_eq!(one.workspaces[0].tabs.len(), 1, "a workspace keeps one tab");
    }

    #[test]
    fn a_helper_for_another_workspaces_folder_starts_in_that_workspace() {
        let mut l = Layout::fit(None, &[], &[]);
        l.workspaces[0].path = "C:\\me\\app".into();
        l.workspaces.push(new_workspace("C:\\me\\site"));
        l.place_new(1, None, false, Some("C:\\me\\app"));
        let at = |l: &Layout, p: u32| l.workspaces.iter().position(|w| w.tabs.iter().any(|t| t.leaves().contains(&p)));
        // Spelled otherwise: as Windows has it (sessions::same_dir).
        l.place_new(2, Some(1), false, Some(if cfg!(windows) { "C:/me/Site/" } else { "C:\\me\\site" }));
        assert_eq!(at(&l, 2), Some(1), "the site's workspace");
        l.place_new(3, Some(1), false, Some("C:\\me\\app"));
        l.place_new(4, Some(1), false, Some("C:\\elsewhere"));
        assert_eq!((at(&l, 3), at(&l, 4)), (Some(0), Some(0)), "its own folder or one no workspace is on: beside the pane that asked");
        assert!(l.workspaces[0].tabs.iter().any(|t| t.leaves().len() == 3), "in its tab");
    }

    #[test]
    fn a_restart_brings_the_tabs_back_as_they_were() {
        let mut l = Layout::fit(None, &[], &[]);
        l.place_new(1, None, true, None);
        l.place_new(2, None, true, None);
        l.place_new(3, Some(2), false, None);
        l.workspaces[0].tab = l.workspaces[0].tabs[2].id.clone();
        l.names.insert("3".into(), "build".into());
        l.names.insert("7".into(), "closed long ago".into());
        l.views.insert("2".into(), serde_json::json!({"kind": "flow"}));
        let tabs = |l: &Layout| l.workspaces[0].tabs.iter().map(|t| t.leaves()).collect::<Vec<_>>();
        assert_eq!(tabs(&l), [vec![], vec![1], vec![2, 3]], "a fresh workspace's empty tab, then two");

        let back = Layout::fit(Some(l.clone()), &[1, 2, 3], &[]);
        assert_eq!(tabs(&back), tabs(&l), "every pane back where it was, no tab added");
        assert_eq!(back.workspaces[0].tab, l.workspaces[0].tab, "the tab that was shown");
        assert!(back.views.is_empty(), "a view whose id a pane has now is gone: the pane is shown");
        assert_eq!(back.names.keys().collect::<Vec<_>>(), ["3"], "names of panes gone are forgotten");

        let without = Layout::fit(Some(l), &[2, 3], &[]);
        assert_eq!(tabs(&without), [vec![], vec![2, 3]], "a tab its pane left empty goes; one that was empty stays");
    }

    #[test]
    fn the_wire_shape_is_the_windows() {
        let raw = r#"{"workspaces":[{"id":"w","path":"C:\\x","tabs":[{"id":"t","root":{"dir":"col","ratio":0.3,"a":{"pane":1},"b":{"pane":2}},"focus":2}],"tab":"t"}],"workspace":"w","names":{"1":"build"}}"#;
        let l: Layout = serde_json::from_str(raw).unwrap();
        assert_eq!(serde_json::to_value(&l).unwrap(), serde_json::from_str::<serde_json::Value>(raw).unwrap());
        let mut l = l;
        assert!(l.follow_cd(2, "C:\\y") && l.workspaces[0].path == "C:\\y", "a cd in the focused pane moves the folder");
        assert!(!l.follow_cd(1, "C:\\z"), "not in another pane");
    }
}

// Memory: the files agents read as standing instructions and notes, every account's and the
// workspace folder's, to read and edit (the daemon lists them, memory.rs; only those are read and
// written). A file an agent changed since it was read isn't saved over.
import { useEffect, useState } from "react";
import { client } from "./client";
import { basename } from "./layout";
import { agentName } from "./names";
import type { Account, Agent, MemoryFile } from "./protocol";
import { Page } from "./widgets";
import { shortPath } from "./format";

type Props = { cwd: string; agents: Agent[]; accounts: Account[] };
/** A file's edit not saved: its text, and the file's as it was when the edit began (what saving
 *  checks is still there: reading the files again mustn't make an old edit look current). */
type Drafts = Record<string, { text: string; was: string }>;
type Saving = "saving" | "saved";

const changed = (f: MemoryFile, drafts: Drafts) => !!drafts[f.path] && drafts[f.path].text !== f.text;

/** Whose a group of files is, as the list heads it: the folder, an account, or every account of an
 *  agent; and which (the folder's name, the account's). */
function groupName(group: string, p: Props): [string, string] {
  if (group === "folder") return ["This folder", basename(p.cwd) || "home"];
  const account = p.accounts.find((a) => a.id === group);
  return account ? [agentName(p.agents, account.agent), account.name] : [agentName(p.agents, group), "every account"];
}

/** The files, the folder's first, then each account's in the order they came. */
function FileNav({ files, sel, onSel, drafts, ...p }: Props & { files: MemoryFile[]; sel?: string; onSel: (path: string) => void; drafts: Drafts }) {
  const groups = [...new Set(files.map((x) => x.group))].sort((a, b) => +(b === "folder") - +(a === "folder"));
  if (!files.length) return <p className="settings-help">No agent accounts yet. Set one up in Settings, and the agent's memory files show here.</p>;
  return groups.map((g) => {
    const [name, which] = groupName(g, p);
    return (
      <div key={g} className="nav-group">
        <div className="nav-head">
          {name} <span>{which}</span>
        </div>
        {files
          .filter((x) => x.group === g)
          .map((x) => (
            <button key={x.path} className={"nav-item" + (x.path === sel ? " on" : "") + (x.exists ? "" : " none")} aria-current={x.path === sel} data-autofocus={x.path === sel || undefined} title={x.path} onClick={() => onSel(x.path)}>
              <span className="nav-name">{x.name}</span>
              <span className="nav-count">{changed(x, drafts) ? "unsaved" : x.exists ? "" : "not made"}</span>
              <span className="nav-sub">{x.about}</span>
            </button>
          ))}
      </div>
    );
  });
}

/** One file: its path, its text to edit, Save (saying "Saving…", then "Saved" a moment); a refused
 *  save says why, and can read it again. */
function FileEdit({ f, draft, onDraft, error, saving, onSave, onReread }: { f: MemoryFile; draft?: string; onDraft: (t: string) => void; error?: string; saving?: Saving; onSave: () => void; onReread: () => void }) {
  const unchanged = draft === undefined || draft === f.text;
  return (
    <section className="vs-body memory-body">
      <header className="memory-head">
        <h3>{f.name}</h3>
        <span>{f.about}</span>
        <div className="vs-file">
          <span title={f.path}>{shortPath(f.path, 60)}</span>
        </div>
      </header>
      <textarea
        className="memory-text"
        aria-label={f.name}
        spellCheck={false}
        value={draft ?? f.text}
        placeholder={f.exists ? "" : "This file doesn't exist yet. Saving what you write here creates it."}
        onChange={(e) => onDraft(e.target.value)}
        onKeyDown={(e) => e.key === "s" && (e.ctrlKey || e.metaKey) && (e.preventDefault(), saving !== "saving" && !unchanged && onSave())}
      />
      <div className="memory-actions">
        {error && (
          <span className="vs-warn" role="alert">
            {error}
          </span>
        )}
        <span className="fe-spacer" />
        {error && (
          <button className="btn" onClick={onReread}>
            Read it again (drops your changes)
          </button>
        )}
        <button className="btn primary" title="Save (Ctrl+S)" disabled={saving === "saving" || unchanged} onClick={onSave}>
          {saving === "saving" ? "Saving…" : saving === "saved" && unchanged ? "Saved" : "Save"}
        </button>
      </div>
    </section>
  );
}

/** Edits not saved, kept while the view isn't shown (going elsewhere is no reason to lose them). */
let kept: Drafts = {};

export function Memory(p: Props) {
  const [files, setFiles] = useState<MemoryFile[] | null>(null);
  const [error, setError] = useState<string>();
  const [sel, setSel] = useState<string>();
  const [drafts, setKept] = useState(kept);
  const setDrafts = (f: Drafts | ((d: Drafts) => Drafts)) => setKept((d) => (kept = typeof f === "function" ? f(d) : f));
  const read = () =>
    client.request({ t: "memory", cwd: p.cwd }).then(
      (m) => (setFiles(m.files), setSel((s) => s ?? m.files[0]?.path), setError(undefined)),
      (e: Error) => setError(e.message),
    );
  useEffect(() => void read(), []);

  const f = files?.find((x) => x.path === sel);
  const [saving, setSaving] = useState<Saving>();
  useEffect(() => {
    if (saving !== "saved") return;
    const t = setTimeout(() => setSaving(undefined), 1500);
    return () => clearTimeout(t);
  }, [saving]);
  const save = (f: MemoryFile) => {
    const { text, was } = drafts[f.path];
    setSaving("saving");
    client.request({ t: "memorysave", path: f.path, was, text, cwd: p.cwd }).then(
      () => {
        setFiles((all) => all!.map((x) => (x.path === f.path ? { ...x, text, exists: true } : x)));
        setDrafts((d) => ({ ...d, [f.path]: { text, was: text } }));
        setError(undefined);
        setSaving("saved");
      },
      (e: Error) => (setError(e.message), setSaving(undefined)),
    );
  };
  const reread = (path: string) => {
    setDrafts(Object.fromEntries(Object.entries(drafts).filter(([k]) => k !== path)));
    void read();
  };
  return (
    <Page title={`Memory · ${basename(p.cwd) || "home"}`} className="memory" actions={<span className="page-note">The instructions agents read before they start, and the notes they keep.</span>}>
      <div className="vs">
        <nav className="vs-nav" aria-label="Memory files">
          {files ? <FileNav {...p} files={files} sel={sel} onSel={(path) => (setSel(path), setSaving(undefined))} drafts={drafts} /> : <p className="settings-help">{error ?? "Reading…"}</p>}
        </nav>
        {f && <FileEdit f={f} draft={drafts[f.path]?.text} onDraft={(t) => setDrafts({ ...drafts, [f.path]: { text: t, was: drafts[f.path]?.was ?? f.text } })} error={error} saving={saving} onSave={() => save(f)} onReread={() => reread(f.path)} />}
      </div>
    </Page>
  );
}

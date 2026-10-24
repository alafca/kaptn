// Issues: the open issues of a workspace's repository (GitHub, GitLab; trackers.rs), to read one or
// start an agent on it in a worktree of its own. Which account they come from: the folder's link,
// else the only one on the repository's host.
import { useEffect, useState } from "react";
import { client } from "./client";
import { ago } from "./format";
import { basename, sameDir, type Workspace } from "./layout";
import type { Issue, IssueSource, MyIssue, TrackerAccount, Watch } from "./protocol";
import { arrowRows, Page, Rows, SIDE_ROWS, type Row } from "./widgets";

type Props = {
  workspaces: Workspace[];
  /** The Captain's watches, as the daemon last said (one may pick up this folder's issues). */
  watches: Watch[];
  /** The active workspace's folder: the one shown first. */
  folder: string;
  onStart: (cwd: string, issue: Issue) => void;
  openUrl: (url: string) => void;
  onSettings: () => void;
  /** A pop-up is over it (Settings, from its own link): it asks again once that's gone. */
  covered: boolean;
};

type Listed = { source: IssueSource; issues: Issue[] } | { error: string };

export function Issues(p: Props) {
  const folders = [...new Set(p.workspaces.map((w) => w.path).filter(Boolean))];
  const [folder, setFolder] = useState(folders.includes(p.folder) ? p.folder : folders[0] ?? "");
  const [mine, setMine] = useState(false);
  const [q, setQ] = useState("");
  const [listed, setListed] = useState<Listed | null>(null);
  const [accounts, setAccounts] = useState<TrackerAccount[]>([]);
  const [links, setLinks] = useState<Record<string, string>>({});
  // Bumped to ask again (another account chosen).
  const [asked, setAsked] = useState(0);

  // Accounts and links only (cheap): who each is signed in as would ask every account's server.
  useEffect(() => {
    if (!p.covered) client.request({ t: "trackers" }).then((m) => (setAccounts(m.accounts), setLinks(m.links)), () => {});
  }, [p.covered, asked]);
  useEffect(() => {
    if (!folder || p.covered) return;
    setListed(null);
    let current = true;
    // Typing waits a moment: one request per pause, not per key.
    const t = setTimeout(() => {
      client.request({ t: "issues", cwd: folder, mine, search: q }).then(
        (m) => current && setListed({ source: m.source, issues: m.issues }),
        (e: Error) => current && setListed({ error: e.message }),
      );
    }, 300);
    return () => ((current = false), clearTimeout(t));
  }, [folder, mine, q, asked, p.covered]);

  const link = (account: string) => void client.request({ t: "trackerlink", path: folder, account: account || null }).then(() => setAsked((n) => n + 1), (e: Error) => setListed({ error: e.message }));
  const linked = Object.entries(links).find(([k]) => sameDir(k, folder))?.[1] ?? "";

  const head = (
    <>
      <select aria-label="Workspace" value={folder} onChange={(e) => setFolder(e.target.value)}>
        {folders.map((f) => (
          <option key={f} value={f}>
            {basename(f)}
          </option>
        ))}
      </select>
      <label className="issues-mine">
        <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Assigned to me
      </label>
      <input className="issues-search" type="search" aria-label="Search issues" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
    </>
  );
  return (
    <Page title="Issues" className="issues" actions={head}>
      {!folders.length ? (
        <p className="box-empty">Open a workspace on a repository's folder to see its issues.</p>
      ) : (
        <>
          <div className="issues-source">
            <span className="mono">{listed && "source" in listed ? `${listed.source.repo} · ${listed.source.account.host}` : basename(folder)}</span>
            <AccountPick accounts={accounts} linked={linked} onPick={link} />
            <button className="link" onClick={p.onSettings}>
              Issue tracker accounts
            </button>
            <PickUp folder={folder} watches={p.watches} />
          </div>
          <div onKeyDown={arrowRows("[data-row]")}>
            <Listing listed={listed} title={mine ? "Assigned to me" : "Open issues"} openUrl={p.openUrl} onStart={(i) => p.onStart(folder, i)} />
          </div>
        </>
      )}
    </Page>
  );
}

/** The issues, or why there are none (no account, not signed in…). */
function Listing({ listed, title, openUrl, onStart }: { listed: Listed | null; title: string; openUrl: (url: string) => void; onStart: (i: Issue) => void }) {
  if (listed && "error" in listed) return <p className="box-empty issues-error">{listed.error}</p>;
  const rows = listed ? listed.issues.map((i) => issueRow(i, openUrl, () => onStart(i))) : [];
  return <Rows title={title} rows={rows} empty={listed ? "No open issues." : "Loading…"} />;
}

/** An issue's row: a click opens it on the web; Start puts an agent on it. */
const issueRow = (i: Issue, openUrl: (url: string) => void, start: () => void): Row => ({
  key: String(i.number),
  text: `#${i.number} ${i.title}`,
  meta: [i.labels.join(", "), i.assignees.join(", "), ago(Date.parse(i.updated))].filter(Boolean).join(" · "),
  title: `${i.title}\nby ${i.author}. Click to open it on the web.`,
  go: () => openUrl(i.url),
  actions: [{ label: "Start", run: start }],
});

/** The label whose issues a Captain watch picks up, and the words that mark its watch. */
const LABEL = "kaptn";
const PICKS_UP = `open issues labelled "${LABEL}"`;
const EVERY = 15;

/** Issues labelled kaptn picked up on their own: a Captain watch, every quarter of an hour, starts an
 *  agent on each one that has none (kaptn refuses a second). Set up here; Home lists it with the
 *  other watches (pause, remove). */
function PickUp({ folder, watches }: { folder: string; watches: Watch[] }) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  // ponytail: its watch is told by its words (the label, the folder); a watch kind of its own if
  // watches ever get more kinds.
  const on = `--folder "${folder}"`; // the folder whole, not one whose name starts the same
  const set = watches.some((w) => w.text.includes(PICKS_UP) && w.text.includes(on));
  const text = `For the repository in ${folder}: list its ${PICKS_UP} (\`kaptn home issues --label ${LABEL} ${on}\`). Start an agent on each one that has none yet: \`kaptn pane spawn --issue <number> --cwd "${folder}" --agent <agent>\` (kaptn refuses an issue that has one; \`kaptn pane accounts\` lists the agents). Then say which you started, if any.`;
  // The daemon tells every window of the new watch: it shows as set from there.
  const add = () => (setAdding(true), void client.request({ t: "watchadd", text, every: EVERY }).then(() => setAdding(false), (e: Error) => (setAdding(false), setError(e.message))));
  return (
    <span role="status">
      {set ? (
        `Issues labelled ${LABEL}: picked up every ${EVERY} minutes`
      ) : (
        <button className="link" disabled={adding} title={`A Captain watch: every ${EVERY} minutes, an agent on each open issue labelled ${LABEL} that has none yet. Only where outsiders can't label issues: on a public repository, an issue form can apply the label for anyone.`} onClick={add}>
          Pick up issues labelled {LABEL}
        </button>
      )}
      {error && <span className="issues-error"> {error}</span>}
    </span>
  );
}

/** Home's box of the open issues assigned to you, every account's, newest change first: a click
 *  opens one; Start (where a workspace is on its repository) puts an agent on it. None while no
 *  tracker account is set up. */
export function YourIssues({ covered, onStart, openUrl }: { covered: boolean; onStart?: (cwd: string, issue: Issue) => void; openUrl: (url: string) => void }) {
  const [issues, setIssues] = useState<MyIssue[] | null>(null);
  const [accounts, setAccounts] = useState(0);
  // Again when a pop-up closes (Settings may have added an account): the daemon keeps them a
  // couple of minutes, so that's cheap.
  useEffect(() => {
    if (!covered) client.request({ t: "myissues" }).then((m) => (setIssues(m.issues), setAccounts(m.accounts)), () => setIssues([]));
  }, [covered]);
  if (!accounts) return null;
  const rows = (issues ?? []).map((i): Row => {
    const row = issueRow(i, openUrl, () => onStart?.(i.folder!, i));
    return { ...row, key: `${i.host}/${i.repo}#${i.number}`, meta: [i.repo, i.account, ago(Date.parse(i.updated))].join(" · "), actions: i.folder && onStart ? row.actions : [] };
  });
  return <Rows title="Your issues" rows={rows} limit={SIDE_ROWS} empty={issues ? "Nothing assigned to you." : "Loading…"} />;
}

/** Which account the folder's issues come from: the one linked, or whichever is on its host. */
function AccountPick({ accounts, linked, onPick }: { accounts: TrackerAccount[]; linked: string; onPick: (id: string) => void }) {
  return (
    <label>
      Account{" "}
      <select value={linked} onChange={(e) => onPick(e.target.value)}>
        <option value="">The one on its host</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name} ({a.host})
          </option>
        ))}
      </select>
    </label>
  );
}

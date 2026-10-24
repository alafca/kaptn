// A stand-in for GitHub's gh, for tests: the few commands kaptn's issue trackers run (trackers.rs),
// answered from one fake repository. Signed in as "e2e" with the usual login, as "e2e-work" with a
// config folder of kaptn's (GH_CONFIG_DIR). `auth login` just succeeds.
const args = process.argv.slice(2);
const user = process.env.GH_CONFIG_DIR ? "e2e-work" : "e2e";
const issue = {
  number: 7,
  title: "Crash on start",
  url: "https://github.com/e2e/demo/issues/7",
  labels: [{ name: "bug" }, { name: "kaptn" }],
  assignees: [{ login: user }],
  author: { login: "reporter" },
  updatedAt: new Date().toISOString(),
};
const other = { ...issue, number: 8, title: "Docs typo", labels: [], assignees: [] };
const out = (v) => console.log(JSON.stringify(v));

if (args[0] === "auth" && args[1] === "login") {
  console.log(`Signed in to ${args[args.indexOf("--hostname") + 1]} (fake)`);
} else if (args[0] === "api" && args.at(-1) === "user") {
  out({ login: user });
} else if (args[0] === "issue" && args[1] === "list") {
  const label = args.includes("--label") ? args[args.indexOf("--label") + 1] : null;
  out((args.includes("@me") ? [issue] : [issue, other]).filter((i) => !label || i.labels.some((l) => l.name === label)));
} else if (args[0] === "search" && args[1] === "issues") {
  out([{ ...issue, repository: { name: "demo", nameWithOwner: "e2e/demo" } }]);
} else if (args[0] === "issue" && args[1] === "view") {
  // The body's `fake:` line is a directive for the fake agent: what it answers, to show it read the issue.
  out({ ...(args[2] === "7" ? issue : other), body: "It crashes.\nfake: answer read issue 7", comments: [{ author: { login: "reporter" }, body: "Still crashes.", createdAt: issue.updatedAt }] });
} else {
  console.error(`fake gh: not faked: ${args.join(" ")}`);
  process.exit(1);
}

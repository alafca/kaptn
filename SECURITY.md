# Security

kaptn runs coding agents with your accounts and a daemon that owns their terminals, so a hole in it
matters. Thanks for looking.

## Reporting

Please don't open a public issue. Report privately through GitHub: the repository's **Security**
tab → **Report a vulnerability**. Say what you found, how to reproduce it, and which version
(`kaptn --version`). You'll get an answer within a week.

## What counts

- Another user or program on the machine reaching the daemon without its token (it listens on
  `127.0.0.1`; windows and the `kaptn` CLI authenticate with a token in kaptn's state folder).
- An agent's credentials leaving its own config folder through kaptn.
- A pane, an agent or a flow doing more than it was allowed (an agent driving panes it shouldn't,
  a read-only helper writing).
- In kaptn dev, the phone remote: pairing without the one-time code, or a paired device going past
  what it was allowed.

What an agent does with the permissions you give it is the agent's (Claude Code, Codex, opencode),
not kaptn's: report those to them.

## Versions

Only the latest release gets fixes.

# Contributing

Pull requests are welcome. A maintainer reviews each one and merges it.

- **Something big** (a new feature, a change in how something works): open an issue first, so
  nobody builds something that won't be merged.
- **A bug fix or small change:** a PR straight away is fine.
- **Before sending:** run `node check.mjs` (lint, types, tests, the daemon's smoke test); with a
  change to the window, `node check.mjs --e2e`. CI runs the same.
- **Keep it focused:** one change per PR, in the style of the code around it.
- **Security issues:** not in a PR or issue; see [SECURITY.md](SECURITY.md).

How the code is laid out: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Building it:
[README](README.md#build-from-source).

By contributing you agree that your contribution is licensed under the project's
[Apache 2.0 license](LICENSE) (its section 5).

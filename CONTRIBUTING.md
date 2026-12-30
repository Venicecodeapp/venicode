# Contributing to venicode

Thanks for looking. venicode is small on purpose, and a privacy tool before it is
anything else, so a few rules matter more here than in most projects.

## Before you start

- **Security problems do not go in issues.** Read [SECURITY.md](SECURITY.md) and
  report privately. A silent privacy downgrade, a secret reaching the model or an
  approval that can be bypassed are all security bugs.
- **Bigger changes start as an issue.** A new tool, a new privacy tier, a change to
  what the charter allows by default: open an issue first so the design can be
  agreed before you write it.
- **Small fixes can go straight to a pull request.** Typos, clearer errors, a test
  for something untested, a bug with an obvious fix.

## Setting up

You need Node 22 or newer and pnpm 11 (`corepack enable` gives you the right one).

```bash
git clone https://github.com/Venicecodeapp/venicode.git
cd venicode
pnpm install
pnpm -r build
node packages/cli/dist/main.js --demo
```

No Venice API key is needed for any of this.

## The checks a pull request has to pass

CI runs these on Linux and Windows for every push, and on macOS weekly and for
every release. Run them locally first:

```bash
pnpm -r typecheck
pnpm test                                   # unit tests, no network
pnpm -r build
pnpm --filter @venicode/harness harness     # whole tasks, reports n/n
node packages/cli/dist/main.js --demo       # the built binary, end to end
```

The last line is there for a reason: the two worst bugs so far passed every test,
because tests import source, and only broke once the built binary ran.

## How the code is laid out

| Package | What it is |
|---|---|
| `packages/venice` | The Venice transport: streaming, the model catalogue, privacy tiers. |
| `packages/core` | The agent itself: the loop, the twelve tools, the charter, sessions, the ledger, MCP. No UI. |
| `packages/cli` | The `venicode` command and the terminal interface. |
| `packages/desktop` | The Electron app. |
| `harness` | End-to-end scenarios that drive the assembled agent through whole tasks. |
| `site` | The website at venicode.com (static, deployed separately). The documentation is written in `site/docs-src/pages`; `pnpm run docs` builds it. |

## Rules for code

- **Tests never touch the network.** The model is a recording at every layer. A
  test that needs a real API key is not a test, it is a demo.
- **Fail closed.** If venicode cannot keep a privacy promise, it refuses. Never add
  a fallback that quietly sends a request at a weaker tier than the one asked for.
- **Nothing phones home.** The only outbound request besides Venice is the update
  check: a plain GET of a static file, with no identifiers. Keep it that way.
- **New behaviour comes with a test.** If it can also go wrong in a whole task, add
  or extend a harness scenario.
- **Keep the diff about one thing.** A fix and a refactor are two pull requests.

## Commits and pull requests

- Write the commit subject as what the change does, prefixed with the area:
  `core: …`, `cli: …`, `desktop: …`, `venice: …`, `site: …`, `docs: …`, `ci: …`.
- Explain *why* in the body when it is not obvious from the diff.
- Fill in the pull request template; it is short.

## Not affiliated with Venice

venicode is an independent project. Questions about Venice's API, pricing,
accounts or models belong with Venice, not here.

By contributing you agree that your contribution is licensed under the project's
[MIT license](LICENSE), and to follow the [code of conduct](CODE_OF_CONDUCT.md).

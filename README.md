# venicode

**Masked coding agent. Your code never leaves unmasked.**

A coding agent — reads your files, edits them, runs your tests — in a terminal or a
desktop window, that talks
to [Venice](https://venice.ai) and shows you which privacy mask it is wearing at all
times. When you ask for a tier it cannot give you, the request is not sent. `sealed`
(end-to-end encryption) is not built yet, so today it is always refused, never faked.

An independent open-source project. Not made by, endorsed by or affiliated with Venice.ai.

> It wears a Venetian *bauta*: a mask defined in law, shaped so the wearer could
> eat, drink and **speak** while staying anonymous. Venice was also the printing
> capital that published what Rome had banned. Privacy and uncensored speech, in one object.

Status: **in development.** Everything below works offline today: the agent loop, the
seven tools, MCP servers, the charter, diff approvals, session persistence, context
compaction, the interactive terminal interface and the desktop app. The Venice transport is written
against the live API but has not been run against a real key yet — that is the one
remaining unknown.

**Documentation: [venicode.com/docs](https://venicode.com/docs)**

## Try it without an API key

```bash
pnpm install && pnpm -r build
node packages/cli/dist/main.js --demo       # run the demo task and exit
node packages/cli/dist/main.js --demo -i    # ...then stay for a session you can poke at
```

The demo runs the real agent — real files, real tools, real permission rules, real diffs —
against a scripted model, on a throwaway project. It reads a file, fixes a bug and runs
the test, showing you each approval prompt on the way:

```
⏺ edit src/sum.ts

unmask edit src/sum.ts  +1 -1
  @@ -1,3 +1,3 @@
   export function sum(a: number, b: number): number {
  -  return a - b;
  +  return a + b;
   }
[y]es / [n]o / [a]lways this session:
```

### The desktop app

```bash
pnpm --filter @venicode/desktop start
```

Same agent, same charter, same diffs — in a window. It stores the API key with the
operating system's keychain (`safeStorage`) and refuses to store it at all if the
machine cannot encrypt it. The renderer runs sandboxed with context isolation and no
Node integration; it cannot reach the filesystem except through the agent.

To build an installable app:

```bash
pnpm --filter @venicode/desktop package
```

The macOS build is **unsigned** — signing needs an Apple developer identity, and a
build that pretends to be signed is worse than one that admits it is not.

### Install the CLI locally

```bash
ln -sf "$PWD/packages/cli/dist/main.js" ~/.local/bin/venicode
```

## With a key

```bash
cp .env.local.example .env.local   # then paste your key from venice.ai/settings/api
node packages/cli/dist/main.js "fix the failing test in src/auth.ts"
```

```
venicode                     start an interactive session
venicode "<task>"            run one task and exit
venicode --resume            continue the most recent session
venicode --resume <id> "…"   continue a specific session
venicode --sessions          list sessions recorded in this directory
venicode --undo              undo the last task's changes to files
venicode --models            list the models for code, with price and privacy

  --privacy <tier>        open | private | tee | sealed    (default: private)
  --model <id>            default: the catalogue's pick for code at your tier
  --effort <level>        how hard the model thinks, for example high
  --plan                  look around, change nothing, answer with a plan
  --image <path>          send a picture with the task (repeat for more)
  --unbound               use the uncensored model
  --yes                   approve every call (hard denials still apply)
  --max-turns <n>         default 50
  --interactive, -i       keep the session open after the task
  --plain                 stream to stdout instead of the full-screen interface
  --no-update-check       skip the version check
```

In a session: `/help` `/plan` `/go` `/undo` `/image` `/charter` `/ledger` `/cost` `/model`
`/models` `/effort` `/privacy` `/resume` `/clear` `/exit`. The [documentation](https://venicode.com/docs/terminal)
explains each one.

Enter sends. `\` or Alt-Enter starts another line, the up arrow walks history, and a
paste stays a paste — it never submits itself, however many newlines it holds. Ctrl-C
interrupts the task; twice quits.

The full-screen interface is used when stdout is a terminal. In a pipe or a CI job it
falls back to plain streaming on its own, so logs stay readable.

Sessions (*ridotti*) are written to `.venicode/ridotto/<id>/` as an append-only
`daybook.jsonl` — every message, in order, never rewritten.

## How it is put together

| Package | What it owns |
|---|---|
| `@venicode/venice` | Transport: streaming chat completions, tool-call assembly, model catalogue, privacy tiers |
| `@venicode/core` | Agent loop, the seven tools, charter, system prompt. Headless |
| `venicode` | CLI: the interactive ink interface, slash commands, approvals, update check |
| `@venicode/desktop` | Electron app: window, keychain storage, the same agent over IPC |

The split is enforced by a simple test: `@venicode/core` must be testable with no terminal,
`@venicode/venice` with no agent.

## What the tiers promise today

| Tier | What it means now |
| --- | --- |
| `open` | Venice's ordinary service. |
| `private` | Venice's no-retention models. The default. |
| `tee` | Only models Venice's catalogue marks as running in a trusted execution environment. venicode checks the catalogue; it does not yet verify an attestation report itself. |
| `sealed` | End-to-end encryption to the enclave. **Not built yet — always refused.** |

A resumed session keeps the tier it was recorded at; resuming it at a weaker one is
refused, because resuming resends the whole conversation.

## Rules that are not negotiable

- **Fail closed.** If the requested privacy tier cannot be met, the request is refused.
  There is no silent downgrade — a guarantee that quietly weakens is worse than none,
  because you keep trusting the first one.
- **The task is never summarised away.** When the window fills, older turns are
  folded into a summary — but the first task and the request in hand stay word for
  word. A session many times the window is summarised a piece at a time, so it can
  always be resumed. A tool result too large to keep is trimmed where it sits, with
  a note saying how to read the rest.
- **Read before edit.** `edit` and overwriting `write` refuse files the agent has not
  read this session. Blind edits destroy work.
- **Secrets are unreadable at any privilege.** `.env`, `*.pem`, `id_rsa`, `.ssh/**`, the
  credential files in your home folder (`~/.aws`, `~/.config/gh`, `~/.git-credentials`,
  `~/.docker/config.json`, …) and friends are in `denyAlways`, which no approval can
  override. Names match in any case and through symlinks; `grep` skips them file by
  file; reading anything outside the project asks first.
- **The shell gets no secrets.** `bash` runs with `VENICE_*` and anything named like a
  credential removed from its environment. A command that names a secret file is
  refused outright — best effort, since a command can always build a path at run time,
  which is why anything beyond one plain read-only command asks first.
- **A repository cannot vouch for itself.** A project's `.venicode/charter.json` can only
  tighten the rules; its `allow` rules are ignored and reported. Rules you trust go in
  `~/.venicode/charter.json`. A project's MCP servers start only after you have seen their
  command lines and said yes, and are asked about again if they change.
- **Approvals are inspectable.** Every write and edit is shown as a real diff before it
  is applied. An approval you cannot inspect is not consent.
- **Resuming does not inherit trust.** A reopened session replays the conversation but
  not the set of files already read, so `edit` must read again in the new process.
- **No telemetry.** Ever. The update check is a plain `GET` of a static JSON file: no
  query string, no identifying header, no version reported upstream, nothing recorded.
  It is skipped entirely in CI, and `--no-update-check` stops it.
- **Third-party tools are not trusted by default.** MCP tools arrive with no standing
  permission, run one at a time, and are never handed the agent's environment — your
  Venice key does not reach someone else's server binary.

## Development

```bash
pnpm test          # 413 tests, no network, no API key
pnpm harness       # 7 task scenarios, the whole agent end to end
pnpm -r build
```

Tests run against recorded SSE streams, including the ugly cases: tool-call arguments
fragmented across chunks, JSON split mid-object across network reads, missing
`finish_reason`, malformed payloads. The MCP tests speak the real protocol to a real
child process; the interface tests render the real components to a string.

On top of those, `harness/` drives the assembled agent through whole tasks — fix a
failing test, recover from a bad edit, refuse to read a secret, survive compaction
mid-task — and reports *n/n*. Both of the bugs that mattered most this far were found
by **running the installed binary**, which the tests cannot do because they import
source. Do that after each change.

### Extending it with MCP

Drop a `.venicode/mcp.json` in the project:

```json
{ "servers": { "sqlite": { "command": "uvx", "args": ["mcp-server-sqlite", "--db", "app.db"] } } }
```

The first time venicode opens the project it shows each server's command line and asks
before starting any of them; the answer is kept in `~/.venicode/trust.json` for exactly
that configuration. With no terminal to ask at, they do not start. Its tools appear as
`mcp__sqlite__<tool>`. A server that will not start is reported and skipped — it never
takes the session down.

See [SECURITY.md](SECURITY.md) for what counts as a security bug and how to report one,
and [RELEASING.md](RELEASING.md) for how a release is cut.

MIT

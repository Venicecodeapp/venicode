<p align="center">
  <a href="https://venicode.com/film">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset=".github/media/mask-still.webp">
      <img src=".github/media/mask.webp" width="100%" alt="In the dark, the eyes of a Venetian mask light up red. &quot;You cannot see my face. That is the point.&quot; Then the moon over Venice, and a name in gold: venicode, the masked coding agent.">
    </picture>
  </a>
</p>

<h1 align="center">venicode</h1>

<p align="center">
  <b>Masked coding agent. Your code never leaves unmasked.</b><br>
  It lives in your terminal and on your desktop, and runs on <a href="https://venice.ai">Venice AI</a>.
</p>

<p align="center">
  <a href="https://venicode.com/film"><b>▶ Watch the film</b></a> (1:33, with sound) &nbsp;·&nbsp;
  <a href="https://venicode.com/docs">Documentation</a> &nbsp;·&nbsp;
  <a href="https://venicode.com">venicode.com</a> &nbsp;·&nbsp;
  <a href="https://x.com/venicodeapp">@venicodeapp</a>
</p>

<p align="center">
  <a href="https://github.com/Venicecodeapp/venicode/actions/workflows/ci.yml"><img src="https://github.com/Venicecodeapp/venicode/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-B08A3E?labelColor=14110F" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/telemetry-none-D9463B?labelColor=14110F" alt="No telemetry">
  <img src="https://img.shields.io/badge/node-22%2B-5FA8A3?labelColor=14110F" alt="Node 22 or newer">
</p>

It reads your files, edits them and runs your tests. It always shows which privacy mask it
is wearing, and when it cannot keep a promise it refuses instead of pretending.

> [!NOTE]
> **In development.** Everything on this page is covered by tests against a scripted model, no key
> needed. On the live Venice API it has had a first day of runs with two models: on small tasks,
> on its own code of 28,000 lines and through a session long enough to be summarised three times.
> [What was tried and what is still unknown](https://venicode.com/docs/limits).

<img src=".github/media/eyes.svg" width="100%" alt="">

## Nothing changes until you say yes

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset=".github/media/yes-still.webp">
  <img src=".github/media/yes.webp" width="100%" alt="The agent reads src/sum.ts and proposes a one-line fix as a diff. The prompt waits: yes, no, or always this session. &quot;But nothing changes, until you say yes.&quot;">
</picture>

Every write is shown to you as a real diff before it lands. Commands ask first, unless they
are one plain, read-only command such as `git status`. Changed your mind? `/undo` takes
back the last task's edits.

## Choose the mask it wears

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset=".github/media/masks-still.webp">
  <img src=".github/media/masks.webp" width="100%" alt="Four masks turn over a dark lagoon, one for each privacy tier: open, private, tee and sealed.">
</picture>

| Mask | What it means today |
| --- | --- |
| `○ open` | Venice's ordinary service. Only when you ask for it. |
| `◐ private` | Venice's no-retention models. **The default.** |
| `◑ tee` | Only models Venice's catalogue marks as running in a trusted execution environment. venicode checks the catalogue; it does not yet verify an attestation report itself. |
| `● sealed` | End-to-end encryption to the enclave. **Not built yet, so it is always refused, never faked.** |

## What it will not do

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset=".github/media/refuse-still.webp">
    <img src=".github/media/refuse.webp" width="270" alt="Pages fly at the mask and burn on a red shield. &quot;And if I cannot keep the promise, I refuse.&quot;">
  </picture>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset=".github/media/seal-still.webp">
    <img src=".github/media/seal.webp" width="270" alt="An envelope marked .env is closed with red wax. &quot;Your secret files stay shut. Even when you tell me to open them.&quot;">
  </picture>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset=".github/media/quiet-still.webp">
    <img src=".github/media/quiet.webp" width="270" alt="Dozens of red eyes in the dark go out, pair by pair. &quot;No telemetry. No tracking.&quot;">
  </picture>
</p>

- **Break a promise quietly.** If the mask you asked for cannot be worn, the request is not
  sent. There is no fallback to a weaker one.
- **Open your secret files.** `.env`, private keys and `~/.ssh` are shut to its file tools at
  every setting, even with `--yes`.
- **Watch you.** No telemetry, ever. The update check is one plain request for a static file,
  and you can turn it off.

<img src=".github/media/eyes.svg" width="100%" alt="">

## Meet it without a key

You need [Node 22+](https://nodejs.org).

```bash
npm install -g https://github.com/Venicecodeapp/venicode/releases/download/v0.1.0/venicode-0.1.0.tgz
venicode --demo
```

The demo is the real agent (real files, real tools, real permission rules, real diffs)
with a scripted model, on a throwaway project. It reads a file, fixes a bug and runs the
test, and asks you at each step. Add `-i` to stay for a session you can poke at.

**On your desktop.** The same agent, the same rules, in a window. There is an
[installer for Windows](https://github.com/Venicecodeapp/venicode/releases/download/v0.1.0/venicode-setup-0.1.0.exe), not signed yet. On macOS and Linux, build it with [pnpm](https://pnpm.io):

```bash
git clone https://github.com/Venicecodeapp/venicode.git && cd venicode
pnpm install && pnpm -r build
pnpm --filter @venicode/desktop start
```

<img src=".github/media/desktop.webp" width="100%" alt="The desktop app after the demo: it read src/sum.ts, edited it, ran the test, and says the test passes now.">

**With your own Venice key.** Paste it into the desktop app's settings, which keep it
encrypted with your system's keychain. For the terminal, put the
key in a `.env.local` file in the project you are working on. The agent is not allowed to
read that file; make sure Git ignores it too.

```bash
cd ~/code/your-project
echo ".env.local" >> .gitignore      # then add the line VENICE_API_KEY=your-key to .env.local
venicode "fix the failing test in src/auth.ts"
```

[Installing, step by step](https://venicode.com/docs/install), on macOS, Windows and Linux.

## What it can do

- **Twelve tools:** read, write, edit, `notebook` (changes one cell of a Jupyter notebook),
  bash, `process` (looks after commands left running in the background), glob, grep, a to-do
  list, `explore` (a read-only helper for large codebases), `fetch` (reads a web page) and
  `search` (searches the web). The last two ask first, every time. Plus any
  [MCP server](https://venicode.com/docs/mcp) you trust.
- **Plan first.** `/plan` looks around and changes nothing; `/go` does the work.
- **Any model that fits the mask.** `venicode --models` lists them with price and privacy.
- **Sessions that last.** Each one is kept on your disk and can be resumed. Long ones are
  summarised, but your task stays word for word.
- **A spending limit.** `--max-cost 2.50` or `/budget 2.50`, and the session stops asking
  the model once it has cost that much.
- **Pictures, costs, your own commands.** `/image`, `/cost`, and a text file in
  `.venicode/commands/` for anything you type often. `/init` writes the project's
  instruction file, `/export` saves the conversation as Markdown.
- **A check of its own setup.** `venicode --doctor` says what is missing before the first
  task finds out.

<details>
<summary><b>Every command and option</b></summary>

```
venicode                     start an interactive session
venicode "<task>"            run one task and exit
venicode --resume            continue the most recent session
venicode --resume <id> "…"   continue a specific session
venicode --sessions          list sessions recorded in this directory
venicode --sessions --json    the same as one JSON array, for a script
venicode --delete <id>       delete a session
venicode --undo              undo the last task's changes to files
venicode --export            print the last session as Markdown
venicode --doctor            check that everything a task needs is in place
venicode --models            list the models for code, with price and privacy

  --privacy <tier>        open | private | tee | sealed    (default: private)
  --model <id>            default: the catalogue's pick for code at your tier
  --effort <level>        how hard the model thinks (default: high)
  --plan                  look around, change nothing, answer with a plan
  --image <path>          send a picture with the task (repeat for more)
  --unbound               use the uncensored model
  --yes                   approve every call (hard denials still apply)
  --max-turns <n>         default 50
  --max-cost <usd>        stop once the session has cost this much
  --cwd <path>            working directory
  --interactive, -i       keep the session open after the task
  --plain                 stream to stdout instead of the full-screen interface
  --json                  with --sessions: print the list as one JSON array
  --no-update-check       skip the version check
```

In a session: `/help` `/plan` `/go` `/undo` `/init` `/image` `/charter` `/ledger` `/compact`
`/cost` `/budget` `/export` `/model` `/models` `/effort` `/privacy` `/resume` `/clear`
`/exit`. Tab finishes a command. The
[documentation](https://venicode.com/docs/terminal) explains each one.

Enter sends. `\` or Alt-Enter starts another line, the up arrow walks history, and a paste
never submits itself, however many newlines it holds. Ctrl-C interrupts the task; twice
quits. In a pipe or a CI job the full-screen interface steps aside for plain streaming.

</details>

<details>
<summary><b>The rules, in full</b></summary>

- **Fail closed.** If the requested privacy tier cannot be met, the request is refused.
  There is no silent downgrade. A guarantee that quietly weakens is worse than none,
  because you keep trusting the first one. A resumed session keeps the tier it was recorded
  at; resuming it at a weaker one is refused, because resuming resends the conversation.
- **The task is never summarised away.** When the window fills, older turns are folded into
  a summary, but the first task and the request in hand stay word for word. A tool result
  too large to keep is trimmed where it sits, with a note saying how to read the rest.
- **Read before edit.** `edit` and overwriting `write` refuse files the agent has not read
  this session. Blind edits destroy work.
- **Secrets are unreadable at any privilege.** `.env`, `*.pem`, `id_rsa`, `.ssh/**`, the
  credential files in your home folder (`~/.aws`, `~/.config/gh`, `~/.git-credentials`,
  `~/.docker/config.json`, …) and friends are in `denyAlways`, which no approval can
  override. Names match in any case and through symlinks; `grep` skips them file by file;
  reading anything outside the project asks first.
- **The shell gets no secrets.** `bash` runs with `VENICE_*` and anything named like a
  credential removed from its environment. A command that names a secret file is refused
  outright. That is best effort, since a command can always build a path at run time, which
  is why anything beyond one plain read-only command asks first.
- **A repository cannot vouch for itself.** A project's `.venicode/charter.json` can only
  tighten the rules; its `allow` rules are ignored and reported. Rules you trust go in
  `~/.venicode/charter.json`. A project's MCP servers start only after you have seen their
  command lines and said yes, and are asked about again if they change.
- **Approvals are inspectable.** Every write and edit is shown as a real diff before it is
  applied. An approval you cannot inspect is not consent.
- **Resuming does not inherit trust.** A reopened session replays the conversation but not
  the set of files already read, so `edit` must read again in the new process.
- **No telemetry.** Ever. The update check is a plain `GET` of a static JSON file: no query
  string, no identifying header, no version reported upstream, nothing recorded. It is
  skipped entirely in CI, and `--no-update-check` stops it.
- **Third-party tools are not trusted by default.** MCP tools arrive with no standing
  permission, run one at a time, and are never handed the agent's environment, so your
  Venice key does not reach someone else's server binary.

</details>

<details>
<summary><b>Extending it with MCP</b></summary>

Drop a `.venicode/mcp.json` in the project:

```json
{ "servers": { "sqlite": { "command": "uvx", "args": ["mcp-server-sqlite", "--db", "app.db"] } } }
```

The first time venicode opens the project it shows each server's command line and asks
before starting any of them; the answer is kept in `~/.venicode/trust.json` for exactly that
configuration. With no terminal to ask at, they do not start. Its tools appear as
`mcp__sqlite__<tool>`. A server that will not start is reported and skipped; it never takes
the session down.

</details>

## Look behind the mask

There is no one there. Only the source.

| Package | What it owns |
|---|---|
| [`@venicode/venice`](packages/venice) | Transport: streaming chat completions, tool-call assembly, model catalogue, privacy tiers |
| [`@venicode/core`](packages/core) | Agent loop, the twelve tools, charter, system prompt. Headless |
| [`venicode`](packages/cli) | CLI: the interactive ink interface, slash commands, approvals, update check |
| [`@venicode/desktop`](packages/desktop) | Electron app: window, keychain storage, the same agent over IPC |

`@venicode/core` must be testable with no terminal, `@venicode/venice` with no agent.

```bash
pnpm test          # 1036 tests, no network, no API key
pnpm harness       # 10 task scenarios, the whole agent end to end
```

Tests run against recorded streams, including the ugly cases: tool-call arguments split
across chunks, JSON cut mid-object, malformed payloads. The harness drives the assembled
agent through whole tasks: fix a failing test, recover from a bad edit, refuse to read a
secret, survive compaction halfway.

To build an installable desktop app, run `pnpm --filter @venicode/desktop package`. The
builds are **unsigned**: signing needs a developer identity, and a build that pretends to be
signed is worse than one that admits it is not. The
[code signing policy](https://venicode.com/docs/code-signing) says what is signed and who approves it.

[CONTRIBUTING.md](CONTRIBUTING.md) is the way in, [SECURITY.md](SECURITY.md) says what counts
as a security bug and how to report one, and [RELEASING.md](RELEASING.md) how a release is cut.

## Why a mask

> In the Republic of Venice the *bauta* was a matter of law, not costume. It was shaped so
> the wearer could eat, drink and **speak** without being known. Venice was also where books
> banned elsewhere were printed. Privacy and free speech, in one object.

<img src=".github/media/eyes.svg" width="100%" alt="">

<p align="center"><sub>
A project of the <a href="https://vvveity.com">vvveity</a> lab · <a href="https://x.com/venicodeapp">@venicodeapp</a> · <a href="https://x.com/vvveity">@vvveity</a><br>
MIT licensed. An independent open-source project.<br>
Not made by, endorsed by or affiliated with Venice.ai.
</sub></p>

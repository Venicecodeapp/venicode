# venicode

**Masked coding agent. Your code never leaves unmasked.**

A coding agent that reads your files, edits them and runs your tests — and shows
you which privacy mask it is wearing at all times. It talks to
[Venice](https://venice.ai), and when you ask for a tier it cannot meet, the
request is **not sent**.

```bash
npm install -g https://github.com/Venicecodeapp/venicode/releases/download/v0.1.0/venicode-0.1.0.tgz
venicode                     # interactive session
venicode "fix the failing test in src/auth.ts"
venicode --demo              # see it work with no API key at all
```

```
  --privacy <tier>    open | private | tee | sealed   (default: private)
  --model <id>        default: first catalogue model that can call tools
  --unbound           use the uncensored model
  --interactive, -i   keep the session open after the task
  --yes               approve every call (hard denials still apply)
  --plain             stream to stdout instead of the full-screen interface
  --no-update-check   skip the version check
```

In a session: `/help` `/charter` `/ledger` `/model` `/privacy` `/resume` `/clear` `/exit`.

## What is different about it

- **Fail closed.** If the requested privacy tier cannot be met, the request is
  refused. There is no silent downgrade — a guarantee that quietly weakens is
  worse than none, because you keep trusting the first one.
- **Secrets are unreadable at any privilege.** `.env`, `*.pem`, `id_rsa`,
  `.ssh/**` and friends cannot be read even if you approve everything.
- **Approvals are inspectable.** Every write and edit is shown as a real diff
  before it is applied.
- **No telemetry. Ever.** The update check is a plain `GET` of a static JSON
  file: no query string, no identifying header, no version reported upstream.

Needs Node 22+ and a Venice API key (`VENICE_API_KEY`, or `.env.local` in the
project). `venicode --demo` needs neither.

Full documentation: https://github.com/Venicecodeapp/venicode

MIT

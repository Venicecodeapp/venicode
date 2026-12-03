# Security

bauta is a privacy tool. A bug here is not an inconvenience — it is the whole
product failing. Please report problems rather than filing them publicly.

## Reporting

Open a private advisory on the repository, or write to `security@bauta.sh`.
Please include what you did, what happened, and what you expected. We aim to
acknowledge within 72 hours.

Do not open a public issue for anything that exposes user data.

## What we consider a security bug

- **A silent privacy downgrade.** Running at a weaker tier than the one asked
  for, without refusing. bauta must fail closed: if `sealed` cannot be
  verified, the request must not be sent at all.
- **A secret reaching the model.** `read`, `grep` and `bash` must not be able
  to put `.env`, private keys, `.npmrc` or `~/.ssh` into a prompt — including
  by way of a path that dodges the charter's patterns.
- **An approval that can be bypassed.** Anything that lets a tool mutate the
  filesystem or run a command without the charter's decision being honoured,
  including through an MCP server.
- **Data in the update check.** It is a plain GET of a static JSON file and
  must stay that way. Any identifier, version string, query parameter or
  header that could be used to count or track users is a bug.
- **An environment leak into a subprocess.** MCP servers and `bash` must not
  receive the Venice API key.

## What is not a security bug

- The model writing bad code. That is what `unmask` and the charter exist for.
- `--yes` approving ordinary tool calls. That is the documented meaning of the
  flag. Hard denials still apply to it; if they do not, that *is* a bug.
- `--unbound` producing output someone dislikes. Model behaviour is Venice's
  surface, not ours.

## Scope

The `sealed` transport is deliberately **not implemented** — it throws rather
than pretending. Reports that it does not encrypt are expected and will be
closed as known. Reports that it silently *succeeds* without attestation are
critical.

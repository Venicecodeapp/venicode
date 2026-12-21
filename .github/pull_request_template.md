## What this changes

<!-- One or two sentences. Link the issue if there is one: "Fixes #123". -->

## Why

<!-- The problem it solves, if the diff does not make that obvious. -->

## Checklist

- [ ] `pnpm -r typecheck`, `pnpm test` and the harness pass locally
- [ ] New behaviour has a test (and a harness scenario if it can go wrong in a whole task)
- [ ] Nothing new is sent off the user's machine, or the PR says exactly what and why
- [ ] No privacy tier can now be quietly weaker than the one asked for

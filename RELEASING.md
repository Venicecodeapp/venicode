# Releasing

Three packages go to npm, in this order, because each must exist on the
registry before the one that names it:

1. `@bauta/venice` — no workspace dependencies
2. `@bauta/core` — depends on `@bauta/venice`
3. `bauta` — the CLI; bundles both into `dist/main.js`

## Before the first publish

- [ ] `npm login` — the publish path is the **web flow**. The 64-hex strings
      npm shows you as "recovery keys" are not tokens and not OTPs; do not try
      to paste one as a credential.
- [ ] Claim the `@bauta` scope and the bare `bauta` name. Both were free when
      last checked (16 Nov 2026) — verify before relying on it.
- [ ] Add `NPM_TOKEN` (automation token) to the repository secrets, for the
      release workflow.
- [ ] Decide about `bauta.sh`. It is hardcoded in two places —
      `MANIFEST_URL` in `packages/cli/src/update.ts` and the address in
      `SECURITY.md` — and is **not registered yet**. Until it is, the update
      check simply finds nothing and says nothing, which is the intended
      failure mode, so this does not block a release.

## Publishing is public, even from a private repository

`npm publish` ships `dist/`, which is bundled but readable. Anyone can run
`npm view bauta` and read it. If the repository is private in order to keep
the approach to yourself until the `sealed` transport works, then publishing
to npm defeats that — the two decisions are really one decision. Either go
public and publish, or hold both.

## Each release

```bash
pnpm install --frozen-lockfile
pnpm -r typecheck
pnpm test                               # no network, no API key
pnpm -r build
pnpm --filter @bauta/harness harness    # n/n
node packages/cli/dist/main.js --demo   # run the BUILT binary
```

Then bump all four `package.json` versions together (the three published ones
plus `@bauta/desktop`), keep the workspace ranges at `^<new version>`, commit,
and push a matching tag:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

The release workflow refuses to publish if a package version and the tag
disagree.

### Versioning note

Stay on `0.0.x` for nothing. `^0.0.x` ranges pin exactly in semver, which
means a patch to `@bauta/venice` would not reach anyone depending on
`^0.0.1`. Hence starting at `0.1.0`.

## The desktop app

Not part of the npm release. `pnpm --filter @bauta/desktop package` builds
installers into `packages/desktop/release/`.

macOS builds are **unsigned**, and an unsigned `.dmg` downloaded through a
browser is quarantined by Gatekeeper — the user sees "bauta is damaged and
can't be opened", which is a block, not a warning. Shipping a download means
paying for an Apple developer identity and notarizing. Until then the desktop
app is a build-from-source artifact, not a download; telling a *privacy* tool's
users to run `xattr -d com.apple.quarantine` is the worst possible first
impression.

When it does ship, the binaries belong in GitHub Releases — free bandwidth,
checksums, version history — with the website linking to them rather than
hosting them.

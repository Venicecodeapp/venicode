# Releasing

Three packages go to npm, in this order, because each must exist on the
registry before the one that names it:

1. `@veniceapp/venice` — no workspace dependencies
2. `@veniceapp/core` — depends on `@veniceapp/venice`
3. `veniceapp` — the CLI; bundles both into `dist/main.js`

## Before the first publish

- [ ] `npm login` — the publish path is the **web flow**. The 64-hex strings
      npm shows you as "recovery keys" are not tokens and not OTPs; do not try
      to paste one as a credential.
- [ ] Claim the `@veniceapp` scope (create the npm organisation) and the bare
      `veniceapp` name. Both were free when last checked (20 Dec 2026) —
      verify before relying on it.
- [ ] Add `NPM_TOKEN` (automation token) to the repository secrets, for the
      release workflow.
- [ ] The domain. `MANIFEST_URL` in `packages/cli/src/update.ts` is empty
      until the project's own domain is live, and with no address the CLI
      makes no update request at all — never point it at a domain we do not
      hold. Once the domain is live, serve `latest.json` there (`{"version":
      "x.y.z", "url": "…"}`), set the address, and add a security contact
      address to `SECURITY.md`. Not a release blocker.

## Publishing is public, even from a private repository

`npm publish` ships `dist/`, which is bundled but readable. Anyone can run
`npm view veniceapp` and read it. If the repository is private in order to keep
the approach to yourself until the `sealed` transport works, then publishing
to npm defeats that — the two decisions are really one decision. Either go
public and publish, or hold both.

## Each release

```bash
pnpm install --frozen-lockfile
pnpm -r typecheck
pnpm test                               # no network, no API key
pnpm -r build
pnpm --filter @veniceapp/harness harness    # n/n
node packages/cli/dist/main.js --demo   # run the BUILT binary
```

Then bump all four `package.json` versions together (the three published ones
plus `@veniceapp/desktop`), keep the workspace ranges at `^<new version>`, commit,
and push a matching tag:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

The release workflow refuses to publish if a package version and the tag
disagree.

### Versioning note

Stay on `0.0.x` for nothing. `^0.0.x` ranges pin exactly in semver, which
means a patch to `@veniceapp/venice` would not reach anyone depending on
`^0.0.1`. Hence starting at `0.1.0`.

## The desktop app

Not part of the npm release. `pnpm --filter @veniceapp/desktop package` builds
installers into `packages/desktop/release/`.

macOS builds are **unsigned**, and an unsigned `.dmg` downloaded through a
browser is quarantined by Gatekeeper — the user sees "veniceapp is damaged and
can't be opened", which is a block, not a warning. Shipping a download means
paying for an Apple developer identity and notarizing. Until then the desktop
app is a build-from-source artifact, not a download; telling a *privacy* tool's
users to run `xattr -d com.apple.quarantine` is the worst possible first
impression.

When it does ship, the binaries belong in GitHub Releases — free bandwidth,
checksums, version history — with the website linking to them rather than
hosting them.

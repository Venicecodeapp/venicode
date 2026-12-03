# Build resources

electron-builder reads this directory for the app icon.

`icon.icns` is **not committed** — it is generated from the approved artwork,
which lives in `brand/`:

```sh
./scripts/make-icon.sh ../../brand/03-appicon.png
```

Until that PNG exists, builds carry the default Electron icon. That is on
purpose: a placeholder icon of my own invention would end up shipped and then
be hard to notice and remove.

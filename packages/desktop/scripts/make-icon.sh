#!/bin/sh
# Turns a square PNG into build/icon.icns, which electron-builder picks up
# automatically. Mechanical conversion only — the artwork is not made here.
#
#   ./scripts/make-icon.sh ../../brand/03-appicon.png
#
# macOS ships sips and iconutil, so there is no dependency to install.
set -eu

src=${1:-../../brand/03-appicon.png}
if [ ! -f "$src" ]; then
  echo "No such file: $src" >&2
  echo "Drop the approved app-icon PNG (1024x1024) into brand/ first." >&2
  exit 1
fi

width=$(sips -g pixelWidth "$src" | awk '/pixelWidth/ {print $2}')
height=$(sips -g pixelHeight "$src" | awk '/pixelHeight/ {print $2}')
if [ "$width" != "$height" ]; then
  echo "Icon must be square; $src is ${width}x${height}." >&2
  exit 1
fi
if [ "$width" -lt 1024 ]; then
  echo "Warning: ${width}px source. macOS wants 1024 for the largest slice." >&2
fi

out=$(mktemp -d)/icon.iconset
mkdir -p "$out"

# The set macOS actually asks for: each size at 1x and 2x.
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$src" --out "$out/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$src" --out "$out/icon_${size}x${size}@2x.png" >/dev/null
done

mkdir -p build
iconutil -c icns "$out" -o build/icon.icns
rm -rf "$(dirname "$out")"

echo "build/icon.icns written from $src"
echo "Rebuild with: pnpm package"

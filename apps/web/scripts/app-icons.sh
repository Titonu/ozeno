#!/bin/sh
# Makes the home-screen icons in public/icons from the brand files. Needs rsvg-convert (librsvg).
# Run it again only when the brand files change; the PNG files are kept in the repository.
set -eu
cd "$(dirname "$0")/.."
LOGO=public/brand/logo
OUT=public/icons
mkdir -p "$OUT"
rsvg-convert -w 192 -h 192 "$LOGO/ozeno-app-icon.svg" -o "$OUT/ozeno-192.png"
rsvg-convert -w 512 -h 512 "$LOGO/ozeno-app-icon.svg" -o "$OUT/ozeno-512.png"
rsvg-convert -w 512 -h 512 "$LOGO/ozeno-app-icon-maskable.svg" -o "$OUT/ozeno-maskable-512.png"
# An iPhone cuts the corners itself and shows black behind a transparent one, so it gets the full square.
rsvg-convert -w 180 -h 180 "$LOGO/ozeno-app-icon-maskable.svg" -o "$OUT/ozeno-180.png"

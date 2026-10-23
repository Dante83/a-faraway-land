#!/usr/bin/env bash
# Saved-mask checks. Pure Node over typed arrays — no venv, no browser.
#
#   check-raster.js        — MaskRaster ≡ the World workspace's old flat replay (byte-exact),
#                            generator combine/levels/invert, supersede-in-first-slot, tail append.
#   check-library-fold.js  — MaskLibrary op log (undo/redo/delete/duplicate/round-trip) and a
#                            linked mask gating the terrain fold and the CPU texture fold.
#   check-groups.js        — folder compositing (isolate vs pass-through) for both folds.
set -euo pipefail
cd "$(dirname "$0")"
fail=0
for f in check-raster.js check-library-fold.js check-groups.js check-seam-slope.js; do
  [ -f "$f" ] || continue
  echo "=== $f ==="
  node "$f" || fail=1
done
exit $fail

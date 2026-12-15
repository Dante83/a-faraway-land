#!/usr/bin/env bash
# Saved-mask checks. Pure Node over typed arrays — no venv, no browser.
#
#   check-raster.js        — MaskRaster ≡ the World workspace's old flat replay (byte-exact),
#                            generator combine/levels/invert, supersede-in-first-slot, tail append.
#   check-library-fold.js  — MaskLibrary op log (undo/redo/delete/duplicate/round-trip) and a
#                            linked mask gating the terrain fold and the CPU texture fold.
#   check-groups.js        — folder compositing (isolate vs pass-through) for both folds.
#   check-waterline.js     — terrain layer above/below-water strengths + the Height Curve fn.
#   check-flatten-level.js — Flatten to a Height on a Replace/Raise/Lower layer sets the level.
#   check-replace-over-below.js — Replace/Raise/Lower layers sculpt the ground below them.
#   check-lower-over-floor.js — Lower on an Add layer digs other layers' land over a floor pristine.
#   check-ground-fold.js   — the editor's off-screen LOD-0 ground (what roads solve on) folds a
#                            non-additive stack instead of adding it up.
#   check-base-replaced.js — a tile re-sourced to pristine under the fold cache is not doubled.
set -euo pipefail
cd "$(dirname "$0")"
fail=0
for f in check-raster.js check-library-fold.js check-groups.js check-seam-slope.js check-waterline.js check-flatten-level.js check-replace-over-below.js check-lower-over-floor.js check-ground-fold.js check-base-replaced.js; do
  [ -f "$f" ] || continue
  echo "=== $f ==="
  node "$f" || fail=1
done
exit $fail

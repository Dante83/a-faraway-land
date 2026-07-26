#!/usr/bin/env bash
# Texture-coverage resolve checks. Pure Node over typed arrays — no venv, no browser.
#
#   check-baseline.js    — the properties the CURRENT full replay has; must stay green
#                          through every phase of the incremental-resolve work.
#   check-incremental.js — the repair path proper: incremental ≡ cold full replay.
#   check-replay-cost.js — BrushEngine replay-only work is gated off (Phase 1) and the
#                          repair does work proportional to the NEW tiles, not all of them.
#   check-material-atlas.js — the atlas must size to the LARGEST material (not material 0,
#                          which is a 64x64 scaffold placeholder), and a constant height
#                          map must not count as relief. Dante's "everything is blurry" and
#                          "blending is binary" bugs.
set -euo pipefail
cd "$(dirname "$0")"

fail=0
for f in check-baseline.js check-incremental.js check-replay-cost.js check-material-atlas.js; do
  [ -f "$f" ] || continue
  echo "=== $f ==="
  node "$f" || fail=1
done
exit $fail

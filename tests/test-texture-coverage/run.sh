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
#   check-author-ordering.js — a splat tile arriving before its height tile must not allocate
#                          (and thereby permanently block) the index halves, and a fold that
#                          resolves no material must not blank the world. Dante's "textures
#                          missing right after a project load" bug.
#   check-bucket.js       — the Paint Bucket replay: selection clip, amount, Shift-erase, and
#                          legacy (pre-`fill`) ops still flooding to exactly 1.
#   check-fill-mask.js    — the Fill's click-time region mask: contiguous vs similar, Sample All —
#                          over a whole-extent replay, not the resident tiles.
#   check-tip-decode.js   — brush tips: seed tips unpack 24-bit, imported tips read brightness × alpha.
#   check-emissive.js     — terrain emissive: packed into height G/B/A, strength in paramsTex row 2.
#   check-height-blend.js — height blending must fire at UNEQUAL coverage: the per-material
#                          height-range measurement, its route to paramsTex row 1, and a port
#                          of the shader's blend arithmetic. Dante's "we have a fade but we
#                          don't fade by height" bug.
set -euo pipefail
cd "$(dirname "$0")"

fail=0
for f in check-baseline.js check-incremental.js check-replay-cost.js check-material-atlas.js check-author-ordering.js check-height-blend.js check-bucket.js check-fill-mask.js check-tip-decode.js check-emissive.js; do
  [ -f "$f" ] || continue
  echo "=== $f ==="
  node "$f" || fail=1
done
exit $fail

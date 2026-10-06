#!/bin/bash
# run.sh — Node guard checks for the LOD-coherence invariant (pure compute, no browser):
# a coarse texel always equals the LOD-0 composite at its coincident world position,
# on every producer path (live brush, journal stream-in, bake/transform delta grids),
# and getHeightAt is bilinear-on-finest to match the render pipeline.
set -e
cd "$(dirname "$0")"
echo "=== check-strokes ==="
node check-strokes.js
echo
echo "=== check-bake ==="
node check-bake.js
echo
echo "=== check-transform ==="
node check-transform.js
echo
echo "=== check-getheight ==="
node check-getheight.js
echo
echo "=== check-morph-seams ==="
node check-morph-seams.js
echo
echo "=== check-noise ==="
node check-noise.js
echo
echo "=== check-composite-residency ==="
node check-composite-residency.js
echo
echo "=== check-stroke-residency-journal ==="
node check-stroke-residency-journal.js
echo
echo "=== check-scoped-repair ==="
node check-scoped-repair.js
echo
echo "=== check-macro-paint ==="
node check-macro-paint.js
echo
echo "=== check-ridge-smooth-far ==="
node check-ridge-smooth-far.js
echo
echo "=== check-smooth-size ==="
node check-smooth-size.js
echo
echo "=== check-close-op-far-replay ==="
node check-close-op-far-replay.js

echo
echo "=== check-disk-pyramid ==="
node check-disk-pyramid.js

echo
echo "=== check-whole-world-fold ==="
node check-whole-world-fold.js

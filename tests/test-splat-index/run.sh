#!/bin/bash
# run.sh — Node guard checks for the per-texel splat-index format (pure compute, no browser).
#
# THE INVARIANT: a splat texel carries SLOTS (material id, weight) pairs instead of a fixed
# set of global channels, so a map may hold unlimited materials as long as no single point
# needs more than SLOTS at once. Everything that "filters" a splat — the shader's bilinear,
# the LOD morph, the coarse-tile downsample, the CPU mask query — merges BY MATERIAL ID,
# because interpolating index bytes yields an unrelated material. And where neighbours agree
# on their materials, all of it collapses to the plain weight arithmetic the old
# eight-global-channel pipeline did, which is what keeps existing worlds unchanged.
set -e
cd "$(dirname "$0")"
echo "=== check-fold ==="
node check-fold.js
echo
echo "=== check-gpu-pack ==="
node check-gpu-pack.js
echo
echo "=== check-merge ==="
node check-merge.js
echo
echo "=== check-downsample ==="
node check-downsample.js
echo
echo "=== check-legacy ==="
node check-legacy.js
echo
echo "=== check-remap ==="
node check-remap.js
echo
echo "=== check-remove-sweep ==="
node check-remove-sweep.js
echo
echo "=== check-invariants ==="
node check-invariants.js

echo
echo "=== check-streamer-drain ==="
node check-streamer-drain.js

echo
echo "=== check-splat-export-encoder ==="
node check-splat-export-encoder.js

echo
echo "=== check-splat-mrt-readback ==="
node check-splat-mrt-readback.js

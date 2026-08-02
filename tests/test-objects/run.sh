#!/bin/bash
# run.sh — Node checks for the object-authoring chunk: terrain conform (the CPU mirror of the
# vertex-shader displacement), the Scatter brush's packing kernel, the ground shaping a placed
# object presses into the terrain, LOD level selection, alpha-cutout detection on import, and
# the material-slot identity + dead-map sweep behind hand-assigned PBR textures.
# Pure compute, no deps.
set -e
cd "$(dirname "$0")"
echo "=== check-conform ==="
node check-conform.js
echo
echo "=== check-scatter-pack ==="
node check-scatter-pack.js
echo
echo "=== check-shaping ==="
node check-shaping.js
echo
echo "=== check-lod-select ==="
node check-lod-select.js
echo
echo "=== check-alpha-detect ==="
node check-alpha-detect.js
echo
echo "=== check-split-inherit ==="
node check-split-inherit.js
echo
echo "=== check-material-slots ==="
node check-material-slots.js
echo
echo "=== check-dead-textures ==="
node check-dead-textures.js
echo
echo "=== check-material-levels ==="
node check-material-levels.js

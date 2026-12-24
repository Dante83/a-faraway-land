#!/bin/bash
# run.sh — Node checks for the WaterSolve engine + tile-stack export (pure compute,
# no deps, no browser). The data contract these enforce lives in
# ../../../a-water/a-land-water-contract.md.
set -e
cd "$(dirname "$0")"
echo "=== check-bodies ==="
node check-bodies.js
echo
echo "=== check-rivers ==="
node check-rivers.js
echo
echo "=== check-falls-autolakes ==="
node check-falls-autolakes.js
echo
echo "=== check-carve ==="
node check-carve.js
echo
echo "=== check-fall-sites ==="
node check-fall-sites.js
echo
echo "=== check-spill-forks ==="
node check-spill-forks.js
echo
echo "=== check-continuity ==="
node check-continuity.js
echo
echo "=== check-resolve ==="
node check-resolve.js
echo
echo "=== check-carve-loop ==="
node check-carve-loop.js
echo
echo "=== check-breach ==="
node check-breach.js
echo
echo "=== check-export ==="
node check-export.js
echo
echo "=== check-lake-preview ==="
node check-lake-preview.js

echo
echo "=== check-channels-strokes ==="
node check-channels-strokes.js

echo
echo "=== check-water-selection-ops ==="
node check-water-selection-ops.js

#!/bin/bash
# run.sh — Node checks for the ErosionBake engine (pure compute, no deps, no browser).
set -e
cd "$(dirname "$0")"
echo "=== check-depth ==="
node check-depth.js
echo
echo "=== check-scale ==="
node check-scale.js
echo
echo "=== check-speckle ==="
node check-speckle.js
echo
echo "=== check-continuity ==="
node check-continuity.js
echo
echo "=== check-valley ==="
node check-valley.js
echo
echo "=== check-input ==="
node check-input.js
echo
echo "=== check-thermal ==="
node check-thermal.js
echo
echo "=== check-baseline (vs \${1:-HEAD}) ==="
node check-baseline.js "$@"

echo
echo "=== check-erode-brush ==="
node check-erode-brush.js

echo
echo "=== check-droplet-speed ==="
node check-droplet-speed.js

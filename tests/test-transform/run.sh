#!/bin/bash
# run.sh — Node checks for the selection-transform pipeline (pure compute, no browser).
set -e
cd "$(dirname "$0")"
echo "=== check-residue ==="
node check-residue.js
echo
echo "=== check-fidelity ==="
node check-fidelity.js
echo
echo "=== check-edge ==="
node check-edge.js
echo
echo "=== check-layer-scope ==="
node check-layer-scope.js
echo
echo "=== check-world-edge ==="
node check-world-edge.js
echo
echo "=== check-scale-down ==="
node check-scale-down.js
echo
echo "=== check-clone ==="
node check-clone.js

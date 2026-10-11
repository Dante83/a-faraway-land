#!/bin/bash
# run.sh — Node checks for the selection-transform pipeline (pure compute, no browser).
# Optional arg = git ref for the pre-fix baseline in check-aliasing (default HEAD).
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
echo
echo "=== check-aliasing (vs ${1:-HEAD}) ==="
node check-aliasing.js "$@"

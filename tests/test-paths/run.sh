#!/bin/bash
# run.sh — Node checks for the Paths chunk: PathSolve (roadbed profile, carve grid,
# ribbon sampler, kit walk), whether baking twice moves the ground, the route-op fold
# semantics, and what survives a compile
# (solve packing + the carve invariant a build's road mesh is rebuilt from). Pure
# compute, no deps.
set -e
cd "$(dirname "$0")"
echo "=== check-profile ==="
node check-profile.js
echo
echo "=== check-carve ==="
node check-carve.js
echo
echo "=== check-fixpoint ==="
node check-fixpoint.js
echo
echo "=== check-lod-ground ==="
node check-lod-ground.js
echo
echo "=== check-overlap ==="
node check-overlap.js
echo
echo "=== check-settle ==="
node check-settle.js
echo
echo "=== check-junction-memory ==="
node check-junction-memory.js
echo
echo "=== check-junction-recut ==="
node check-junction-recut.js
echo
echo "=== check-ribbon-kit ==="
node check-ribbon-kit.js
echo
echo "=== check-kit-coverage ==="
node check-kit-coverage.js
echo
echo "=== check-kit-footing ==="
node check-kit-footing.js
echo
echo "=== check-road-relief ==="
node check-road-relief.js
echo
echo "=== check-states ==="
node check-states.js
echo
echo "=== check-forced-states ==="
node check-forced-states.js
echo
echo "=== check-closed ==="
node check-closed.js
echo
echo "=== check-junction ==="
node check-junction.js
echo
echo "=== check-fold ==="
node check-fold.js
echo
echo "=== check-route-export ==="
node check-route-export.js

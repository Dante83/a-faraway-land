#!/bin/bash
# run.sh — Node checks for the Paths chunk: PathSolve (roadbed profile, carve grid,
# ribbon sampler, kit walk) + the route-op fold semantics. Pure compute, no deps.
set -e
cd "$(dirname "$0")"
echo "=== check-profile ==="
node check-profile.js
echo
echo "=== check-carve ==="
node check-carve.js
echo
echo "=== check-ribbon-kit ==="
node check-ribbon-kit.js
echo
echo "=== check-states ==="
node check-states.js
echo
echo "=== check-fold ==="
node check-fold.js

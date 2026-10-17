#!/bin/bash
# run.sh — Node checks for the shallow-water references (pure compute, no deps).
# SOLVER=fv (default: the finite-volume core) or SOLVER=lbm (the lattice-Boltzmann reference).
set -e
cd "$(dirname "$0")"
echo "=== check-physics (${SOLVER:-fv}) ==="
node check-physics.js
echo
echo "=== check-steady (${SOLVER:-fv}) ==="
node check-steady.js
echo
echo "=== check-fv-falls ==="
node check-fv-falls.js

# LAST, and skipped where it cannot run: the GPU stepper against the CPU reference, scene by
# scene, in headless Chrome (WaterFVGPU.js). It needs a Chrome and, on its very first run,
# the network (it caches three.js under .cache/). SKIP_GPU=1 skips it outright.
echo
if [ -n "$SKIP_GPU" ]; then
  echo "=== check-gpu-parity (skipped: SKIP_GPU) ==="
elif ! command -v google-chrome >/dev/null && ! command -v chromium >/dev/null && ! command -v chromium-browser >/dev/null; then
  echo "=== check-gpu-parity (skipped: no chrome) ==="
else
  echo "=== check-gpu-parity ==="
  node check-gpu-parity.mjs
  echo
  echo "=== check-fv-bake ==="
  node check-fv-bake.mjs
  echo
  echo "=== check-fv-overlap ==="
  node check-fv-overlap.mjs
fi

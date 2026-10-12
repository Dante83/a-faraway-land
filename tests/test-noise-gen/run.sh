#!/bin/bash
# run.sh — Node guard checks for the NoiseField archetype generator (pure compute,
# no browser): determinism / chunk-invariance (the seam guarantee), fieldId cache-key
# honesty, and per-archetype shape sanity.
set -e
cd "$(dirname "$0")"
echo "=== check-determinism ==="
node check-determinism.js
echo
echo "=== check-archetypes ==="
node check-archetypes.js
echo
echo "=== check-stream-crack ==="
node check-stream-crack.js
echo
echo "=== check-continuity ==="
node check-continuity.js
echo
echo "=== check-replay ==="
node check-replay.js
echo
echo "=== check-supersede ==="
node check-supersede.js
echo
echo "=== check-roundtrip ==="
node check-roundtrip.js
echo
echo "=== check-versioning ==="
node check-versioning.js
# GPU mirror parity needs headless Chrome (+ a GPU, or SWIFTSHADER=1): opt in with GPU=1.
if [ "$GPU" = 1 ]; then
  echo
  echo "=== check-gpu-parity ==="
  node check-gpu-parity.mjs
fi

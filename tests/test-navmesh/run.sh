#!/bin/bash
# run.sh — Node checks for the navmesh chunk (pure compute, no deps, no browser).
# The avatar-facing data contract these enforce lives in
# ../../../a-loveable-avatar/docs/a-land-avatar-contract.md.
set -e
cd "$(dirname "$0")"
echo "=== check-movement ==="
node check-movement.js
echo
echo "=== check-runtime-primitives ==="
node check-runtime-primitives.js
echo
echo "=== check-derivation ==="
node check-derivation.js
echo
echo "=== check-zones ==="
node check-zones.js
echo
echo "=== check-tile-roundtrip ==="
node check-tile-roundtrip.js
echo
echo "=== check-recovery ==="
node check-recovery.js
echo
echo "=== check-surfaces ==="
node check-surfaces.js

echo "=== check-object-yaw ==="
node check-object-yaw.js
echo
echo "=== check-impression ==="
node check-impression.js
echo
echo "=== check-path-nav ==="
node check-path-nav.js
echo
echo "=== check-contact-water ==="
node check-contact-water.js
echo
echo "=== check-manifest ==="
node check-manifest.js

#!/bin/bash
# run.sh — Node guard checks for the vertical encoding/authoring split (pure compute,
# no browser).
#
# THE INVARIANT: bounds.heightEncoding is the only denominator converting a stored
# [0,1] height to metres; bounds.verticalRange is an authoring clamp that must never
# move geometry. Before the split one field did both jobs, so raising the ceiling
# 220 -> 2000 re-read every texel at 9x and small hills became mountains.
set -e
cd "$(dirname "$0")"
echo "=== check-accessor ==="
node check-accessor.js
echo
echo "=== check-invariance ==="
node check-invariance.js
echo
echo "=== check-brush-units ==="
node check-brush-units.js
echo
echo "=== check-op-stability ==="
node check-op-stability.js
echo
echo "=== check-envelope ==="
node check-envelope.js

echo
echo "=== check-flatten ==="
node check-flatten.js

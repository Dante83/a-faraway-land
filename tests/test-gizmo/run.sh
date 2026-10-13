#!/bin/bash
# run.sh — Node checks for the object transform gizmo (pure compute, no browser).
#
# The gizmo lives in editor/src/bridge/gizmo.js, which can't be require()d — see common.js for how
# these checks extract the real functions out of it rather than testing a copy.
set -e
cd "$(dirname "$0")"
echo "=== check-drag-math ==="
node check-drag-math.js
echo
echo "=== check-handles ==="
node check-handles.js
echo
echo "=== check-per-axis-scale ==="
node check-per-axis-scale.js
echo
echo "=== check-frames ==="
node check-frames.js

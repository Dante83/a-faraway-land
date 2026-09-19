#!/bin/bash
# run.sh — Node checks for the LBM shallow-water reference (pure compute, no deps).
set -e
cd "$(dirname "$0")"
echo "=== check-physics ==="
node check-physics.js
echo
echo "=== check-steady ==="
node check-steady.js

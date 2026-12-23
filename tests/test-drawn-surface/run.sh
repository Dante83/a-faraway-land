#!/bin/bash
# run.sh — the ground as DRAWN (headless Chromium):
#   gpu-parity      TerrainDirector.getDisplacementAt samples what terrain.vert's displacement samples
set -e
cd "$(dirname "$0")"
echo "=== gpu-parity ==="
node gpu-parity.js

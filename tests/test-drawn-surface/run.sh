#!/bin/bash
# run.sh — the ground as DRAWN (headless Chromium):
#   gpu-parity      TerrainDirector.getDisplacementAt samples what terrain.vert's displacement samples
#   terrain-links   the real terrain programs compile, link and draw (needs the baked test world)
# AFRAME_DIST=/path/aframe.min.js for the second, else the CDN.
set -e
cd "$(dirname "$0")"
echo "=== gpu-parity ==="
node gpu-parity.js
echo
echo "=== terrain-links ==="
node terrain-links.js

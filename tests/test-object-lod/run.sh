#!/bin/bash
# run.sh — a compiled world's object LODs, streamed by distance (headless Chromium):
#   check-stream   coarse-first load, prefetch of finer levels, live slot-in (no rebuild),
#                  eviction under the memory budget, wake-on-approach for far models
# AFRAME_DIST=/path/aframe.min.js, else the CDN.
set -e
cd "$(dirname "$0")"
echo "=== check-stream ==="
node check-stream.js

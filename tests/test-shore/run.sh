#!/bin/bash
# run.sh — Node guard checks for ShoreBake (pure compute, no browser): beach plane +
# offshore shelf sculpted from the sea-level contour of a synthetic island, with
# determinism, band scoping, waterline pinning, and continuity.
set -e
cd "$(dirname "$0")"
echo "=== check-shore ==="
node check-shore.js
echo
echo "=== check-masks ==="
node check-masks.js

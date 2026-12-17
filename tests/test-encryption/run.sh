#!/bin/bash
# run.sh — "Encrypt object files" (Project Properties): the file format and keys in Node, then an
# encrypted build's objects loaded by the real runtime in Chromium and Firefox.
#   bash tests/test-encryption/run.sh [<a build's dist/ folder, to measure download sizes>]
# The browser check needs Playwright (as tests/test-ktx2 does), ffmpeg and a KTX2 encoder; it SKIPs without them.
set -e
cd "$(dirname "$0")"
echo "=== check-asset-crypto ==="
node check-asset-crypto.mjs "$@"
echo
echo "=== check-encrypted-runtime ==="
node check-encrypted-runtime.js

#!/bin/bash
# test-terrain-import — the heightmap decoders behind File → Import Heightmap… (needs ImageMagick).
cd "$(dirname "$0")"
fail=0
echo "=== check-decode ==="
node check-decode.js || fail=1
exit $fail

#!/bin/bash
# test-terrain-import — the heightmap decoders/encoders behind File → Import/Export Heightmap… (needs ImageMagick).
cd "$(dirname "$0")"
fail=0
echo "=== check-decode ==="
node check-decode.js || fail=1
echo "=== check-encode ==="
node check-encode.js || fail=1
exit $fail

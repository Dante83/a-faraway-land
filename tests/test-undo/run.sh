#!/bin/bash
# test-undo — guards the Ctrl+Z fast path, fallback boundary checkpoint, and worker replay.
cd "$(dirname "$0")"
fail=0
echo "=== check-undo ==="
node check-undo.js || fail=1
echo "=== check-worker-replay ==="
node check-worker-replay.js || fail=1
echo "=== check-worker-shell ==="
node check-worker-shell.js || fail=1
exit $fail

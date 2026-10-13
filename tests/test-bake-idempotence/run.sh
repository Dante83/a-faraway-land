#!/bin/bash
# run.sh — Bake & Export must be idempotent: composing a height tile always starts from
# PRISTINE bytes, never from a previous bake's own output.
set -e
cd "$(dirname "$0")"
echo "=== check-idempotence ==="
node check-idempotence.js
echo
echo "=== check-pristine-pyramid ==="
node check-pristine-pyramid.js

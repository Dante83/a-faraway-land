#!/bin/bash
# run.sh — Node checks for the lighting spine: the authoring records, the bake itself, the
# sun/horizon machinery, and (check-export) the exported tile stack + manifest + reader that
# a dist build ships. Pure compute — no browser, no deps.
#
# The contract these enforce is documented in src/js/core/schema.js's `lighting` block.
set -e
cd "$(dirname "$0")"
for t in lighting light-bake horizon-shadow sun-csm sun-cycle sky-environment check-export; do
  f="$t.test.js"; [ -f "$f" ] || f="$t.js"
  echo "=== $t ==="
  node "$f"
  echo
done

# LAST on purpose. This one fails when src/glsl is AHEAD of the generated shaders.js — a
# pending manual `create-shader.py` run, not a broken build — so everything with real
# assertions gets to report before it stops the suite.
echo "=== check-shader-regen ==="
node check-shader-regen.js

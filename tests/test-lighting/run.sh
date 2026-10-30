#!/bin/bash
# run.sh — Node checks for the lighting spine: the authoring records, the bake itself, the
# sun/horizon machinery, and (check-export) the exported tile stack + manifest + reader that
# a dist build ships. Pure compute — no browser, no deps.
#
# The contract these enforce is documented in src/js/core/schema.js's `lighting` block.
set -e
cd "$(dirname "$0")"
for t in lighting light-bake horizon-shadow horizon-runtime foreign-sun-anchor sun-csm terrain-caster sun-cycle sky-environment sky-photometry object-photometry dynamic-lights offscreen-tone check-export; do
  f="$t.test.js"; [ -f "$f" ] || f="$t.js"
  echo "=== $t ==="
  node "$f"
  echo
done

# SLOW (~15 s) and FIXTURE-GATED: it sweeps a real 4 km world twice, at the resolution that
# actually ships, to check that rebuilding the sun shadow from cheap coarse height tiles gives
# the same shadow as native ones. That trade is the whole reason a build no longer downloads a
# 55.6 MB horizon.png, so it is worth the seconds. Skips itself without ../green-field-test.
echo "=== horizon-rebuild-parity ==="
node horizon-rebuild-parity.js
echo

# LAST on purpose. This one fails when src/glsl is AHEAD of the generated shaders.js — a
# pending manual `create-shader.py` run, not a broken build — so everything with real
# assertions gets to report before it stops the suite.
echo "=== check-shader-regen ==="
node check-shader-regen.js

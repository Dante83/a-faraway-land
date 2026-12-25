#!/bin/bash
# run.sh — the sampler budget gate.
#
# THE INVARIANT: every program a-land compiles must fit in 16 texture units. That is what WebGL2
# guarantees and all that Windows offers, whatever the GPU: browsers there run on Direct3D 11,
# which has 16 a stage. A program that wants more DOES NOT LINK: no degraded path, no warning the
# user can act on. The small field maps share two atlases for this (runtime/shading/FieldAtlas.js).
#
# The count cannot come from the GLSL. TerrainMaterial compiles three programs off one .frag
# (lit, caster, surface-capture), and `lights: true` makes three add directionalShadowMap[],
# spotShadowMap[], ltc_1 and ltc_2 on top, sized by the scene. So this boots the real editor
# on a real project in headless Chrome and counts samplers on the LINKED PROGRAM.
#
# Usage:
#   tests/test-sampler-budget/run.sh                  # project 'greenfield', floor 16
#   tests/test-sampler-budget/run.sh island-sholes    # another world (objects, water, ...)
#   tests/test-sampler-budget/run.sh greenfield 32    # loosen the floor
#   SWIFTSHADER=1 tests/test-sampler-budget/run.sh    # software rasterizer
#
# ⚠ Measure HEAD as well as your branch. A program that already failed to link is not
#   something your change broke, and only the before/after pair can tell you which it is.
set -e
cd "$(dirname "$0")"
PROJECT="${1:-greenfield}"
FLOOR="${2:-16}"
PORT="${ALAND_EDITOR_PORT:-5179}"

if ! command -v google-chrome >/dev/null && ! command -v chromium >/dev/null \
   && ! command -v chromium-browser >/dev/null; then
  echo "=== check-budget (skipped: no chrome) ==="
  exit 0
fi

# The editor needs its OWN dev server: the project roots are served by vite plugins
# (editor/vite.config.js), not by the static file server the other GPU tests use.
STARTED=""
if ! curl -sf -o /dev/null "http://localhost:$PORT/editor/index.html"; then
  echo "starting the editor dev server on :$PORT"
  ( cd ../../editor && pnpm dev --port "$PORT" >/tmp/aland-budget-vite.log 2>&1 & )
  STARTED=1
  for i in $(seq 1 60); do
    curl -sf -o /dev/null "http://localhost:$PORT/editor/index.html" && break
    sleep 0.5
  done
fi
cleanup(){ [ -n "$STARTED" ] && pkill -f "vite.*--port $PORT" 2>/dev/null; return 0; }
trap cleanup EXIT

# The fast ones first: they need no world and no editor, and they are what actually catch
# the two silent failure modes (a shader that does not compile, and an array texture that
# is not the format it was asked for).
echo "=== check-layer-lifecycle ==="
node check-layer-lifecycle.js

echo
echo "=== check-fields ==="
node check-fields.js

echo
echo "=== check-array-target ==="
node check-array-target.mjs

echo
echo "=== check-shader-compiles ==="
node check-shader-compiles.mjs

echo
echo "=== check-budget (project: $PROJECT, floor: $FLOOR) ==="
node check-budget.mjs "http://localhost:$PORT/editor/index.html?project=$PROJECT" --floor "$FLOOR"

#!/bin/bash
# run.sh — Node checks for the object-authoring chunk: terrain conform (the CPU mirror of the
# vertex-shader displacement), the Scatter brush's packing kernel, the ground shaping a placed
# object presses into the terrain, LOD level selection, alpha-cutout detection on import, the
# material-slot identity + dead-map sweep behind hand-assigned PBR textures, and the two ends of
# a route's wiring into the sun (adopted to receive, offered to the cascades to cast).
# Pure compute, no deps.
set -e
cd "$(dirname "$0")"
echo "=== check-conform ==="
node check-conform.js
echo
echo "=== check-scatter-pack ==="
node check-scatter-pack.js
echo
echo "=== check-shaping ==="
node check-shaping.js
echo
echo "=== check-lod-select ==="
node check-lod-select.js
echo
echo "=== check-lod-fade ==="
node check-lod-fade.js
echo
echo "=== check-load-order ==="
node check-load-order.js
echo
echo "=== check-bin-pack ==="
node check-bin-pack.js

echo "=== check-ground-drop ==="
node check-ground-drop.js
echo
echo "=== check-route-groups ==="
node check-route-groups.js

echo
echo "=== check-route-shadows ==="
node check-route-shadows.js
echo
echo "=== check-tile-math ==="
node check-tile-math.js
echo
echo "=== check-instance-cull ==="
node check-instance-cull.js
echo
echo "=== check-preview-append ==="
node check-preview-append.js
echo
echo "=== check-material-explode ==="
node check-material-explode.js
echo
echo "=== check-alpha-detect ==="
node check-alpha-detect.js
echo
echo "=== check-mip-coverage ==="
node check-mip-coverage.js
echo
echo "=== check-split-inherit ==="
node check-split-inherit.js
echo
echo "=== check-material-slots ==="
node check-material-slots.js
echo
echo "=== check-dead-textures ==="
node check-dead-textures.js
echo
echo "=== check-material-levels ==="
node check-material-levels.js
echo
echo "=== check-build-materials ==="
node check-build-materials.js
echo
echo "=== check-export-userdata ==="
node check-export-userdata.js
echo
echo "=== check-buoyancy ==="
node check-buoyancy.js
echo
echo "=== check-float ==="
node check-float.js
echo
echo "=== check-colliders ==="
node check-colliders.js
echo "=== check-collision-tab ==="
node check-collision-tab.mjs
echo
echo "=== check-hull-section ==="
node check-hull-section.js
echo
echo "=== check-physics-adapter (vendored Rapier) ==="
node check-physics-adapter.mjs
echo
echo "=== check-water-mask (needs three.js; cached) ==="
node check-water-mask.mjs
echo
echo "=== check-anim-instances (needs three.js; cached) ==="
node check-anim-instances.mjs

echo
echo "=== check-link ==="
node check-link.js

echo
echo "=== check-link-lights ==="
node check-link-lights.js

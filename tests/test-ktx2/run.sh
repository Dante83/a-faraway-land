#!/bin/bash
# run.sh — a compiled world's KTX2 (Basis Universal) terrain textures:
#   check-bake          editor/scripts/bake-ktx2.mjs: PNG writer, command lines, a real bake + cache
#   check-compile-bake  compile.js bakeMaterialArrays: layers drawn by the runtime's rasterizer,
#                       the map.json block, skipped/failed paths, B.compile wiring
#   check-runtime       headless Chromium: bake → transcode → CompressedArrayTexture, compared texel
#                       by texel with the PNG path; height bytes identical; fallbacks
# The real-encoder parts SKIP when no encoder is installed (basisu, toktx or ktx;
# ALAND_KTX2_ENCODER=/path/to/one to pick). AFRAME_DIST=/path/aframe.min.js, else the CDN.
set -e
cd "$(dirname "$0")"
echo "=== check-bake ==="
node check-bake.mjs
echo
echo "=== check-compile-bake ==="
node check-compile-bake.js
echo
echo "=== check-runtime ==="
node check-runtime.js

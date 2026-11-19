#!/bin/bash
# run.sh — Node checks for the wind chunk (pure compute, no deps, no browser).
#
# ⚠ WHAT THESE CAN AND CANNOT PROVE. Everything here exercises the CPU twin in
# `src/js/core/wind-field.js` and the shader constants pinned against it. That twin was right
# through an entire session in which the trees on screen were visibly wrong: the fault was in
# how the GPU ADDRESSED the field, not in the field. **A node suite proves the law, never the
# plumbing.** The plumbing is checked in a browser — see WIND.md's "The preview" for
# tests/wind-preview.html, and its "How it was actually found" for the probe traps.
set -e
cd "$(dirname "$0")"

echo "=== wind ==="
node wind.test.js
echo

# Drives the real land-terrain component's tick twice, at two frame times, and asserts the world
# clock moved. It is separate from wind.test.js because it stubs AFRAME to capture the component
# definition, rather than testing the field in isolation — a different kind of test for the one
# failure the field's own suite cannot see: a feature that is silently switched off.
echo "=== check-wind-clock ==="
node check-wind-clock.js
echo

# The underwater current in a real browser (headless Chrome; SWIFTSHADER=1 without a GPU). Like the
# other GPU checks it needs three.js in tests/test-water-lbm/.cache (fetched on first run).
echo "=== check-current ==="
node check-current.mjs
echo

# LAST on purpose, and it fails when src/glsl/wind/wind.glsl is AHEAD of the generated
# wind-shaders.js — a pending manual `create-shader.py` run, not a broken build. Shared with
# test-lighting, which runs it for the terrain shaders in the same spirit.
echo "=== check-shader-regen ==="
node ../test-lighting/check-shader-regen.js

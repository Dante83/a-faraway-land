#!/usr/bin/env bash
# Wind you can hear — the pure halves, headless.
#
# What a surface SOUNDS like (the recipes) is tested in echo-engine:
#   tests/test-echo-engine/node/wind-recipe.test.js  (laws + rendered audio)
#   tests/test-echo-engine/node/wind-layer.test.js   (the plumbing)
#
# Everything here runs in node against the real source files of BOTH repos, loaded the way
# the dist concat loads them. Nothing is mocked, because the two things most likely to break
# are the two things a mock would paper over: the cross-repo mirror of the surface table, and
# the fact that a-land's ERB filterbank and echo's are separate copies that must stay equal.
#
# ⚠ A node suite proves the LAW, never the PLUMBING. Nothing below opens an AudioContext or
# renders a frame, so a descriptor that is perfect here can still reach the ear through a
# voice that was never spawned. Browser verification is a separate obligation, not an
# optional extra — see WIND.md's earthquake section for what that distinction cost once.
set -euo pipefail
cd "$(dirname "$0")/../.."

echo
echo "=== the source ladder: near / cluster / ground ==="
node tests/test-wind-sound/wind-voices.test.js

echo
echo "=== the bridge: instancer + splat -> candidates ==="
node tests/test-wind-sound/source-scan.test.js

echo
echo "=== the baked wind environment stands in for the live reads ==="
node tests/test-wind-sound/wind-env.test.js

echo
echo "=== the creak: the first caller of createOscillator() ==="
node tests/test-wind-sound/wind-creak.test.js

echo
echo "=== the painted surface survives being read to the CPU ==="
node tests/test-wind-sound/splat-cpu.test.js

echo
echo "=== the shared surface table (lockstep with echo-engine) ==="
node tests/test-sound/sound.test.js

echo
echo "=== endless audio: the analysis/synthesis pair the wind voice rides on ==="
node tests/test-sound/texture-synth.test.js

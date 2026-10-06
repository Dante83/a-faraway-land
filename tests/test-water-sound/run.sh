#!/usr/bin/env bash
# Water you can hear: the baked environment + the voice ladder, headless.
# The recipes, splashes, medium and plumbing are tested in echo-engine
# (tests/test-echo-engine/node/water-layer.test.js); the a-water hooks in a-water
# (tests/water-sound-hooks).
set -euo pipefail
cd "$(dirname "$0")/../.."
node tests/test-water-sound/water-sound.test.js

#!/bin/bash
# run.sh — validate the vendored A-Starry-Sky WASM sun engine against skyfield.
#
# Per project Python policy: deps live in a venv here, never installed system-wide /
# --break-system-packages. First run creates the venv and downloads skyfield's de421
# ephemeris (~17 MB) into this directory; subsequent runs reuse both.
set -euo pipefail
cd "$(dirname "$0")"

VENV=venv
if [ ! -d "$VENV" ]; then
  echo "[run.sh] creating venv..."
  python3 -m venv "$VENV"
fi
# shellcheck disable=SC1091
source "$VENV/bin/activate"
pip install --quiet --upgrade pip
pip install --quiet -r requirements.txt

echo "[run.sh] dumping WASM sun positions..."
node dump-sun.js > samples.json

echo "[run.sh] validating against skyfield..."
python3 validate_sun.py samples.json

echo "[run.sh] bake engine checks (HorizonBake + InsolationBake)..."
node test-bakes.js          # synthetic terrain, no WASM
node test-e2e.js            # full pipeline with the real WASM sun track

#!/bin/bash
# Wrapper: activate the src/python venv (creating it on first run) and re-encode a
# world's height pyramid into a new storage envelope, preserving absolute elevations.
# Avoids pip --break-system-packages on system Python.
#
#   ./reencode-height.sh --to 0 2000            # give test-world a 2 km ceiling
#   ./reencode-height.sh --to -500 9000 --dry-run
set -e
cd "$(dirname "$0")"
[ -d venv ] || python3 -m venv venv
source venv/bin/activate
pip install -q -r requirements.txt
python reencode-height.py "$@"

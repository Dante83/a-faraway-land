#!/bin/bash
# Wrapper: activate the src/python venv (creating it on first run) and bake
# the test world. Avoids pip --break-system-packages on system Python.
set -e
cd "$(dirname "$0")"
[ -d venv ] || python3 -m venv venv
source venv/bin/activate
pip install -q -r requirements.txt
python bake-test-world.py "$@"

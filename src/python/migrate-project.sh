#!/bin/bash
# Wrapper: activate the src/python venv (creating it on first run) and copy a world out
# of the repo into the projects root, giving it a .aland project file. Avoids
# pip --break-system-packages on system Python.
#
# The source is COPIED, never moved — the original stays in examples/ untouched.
#
#   ./migrate-project.sh --name test-world
#   ./migrate-project.sh --name test-world --to /somewhere/else --force
set -e
cd "$(dirname "$0")"
[ -d venv ] || python3 -m venv venv
source venv/bin/activate
pip install -q -r requirements.txt
python migrate-project.py "$@"

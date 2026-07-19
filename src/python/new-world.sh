#!/bin/bash
# Wrapper: activate the src/python venv (creating it on first run) and scaffold a new
# flat world. Avoids pip --break-system-packages on system Python.
#
#   ./new-world.sh --name my-world --size 8192 --envelope 0 4000 --base-height 0
#   ./new-world.sh --name lagoon --size 2048 --envelope -200 1000 --base-height -50
set -e
cd "$(dirname "$0")"
[ -d venv ] || python3 -m venv venv
source venv/bin/activate
pip install -q -r requirements.txt
python new-world.py "$@"

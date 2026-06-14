#!/bin/bash
# Wrapper: activate the src/python venv (creating it on first run) and run the
# brush-tip converter. Avoids pip --break-system-packages on system Python.
#
#   ./make-brush-tip.sh art.png --name cliff --also-8bit   # convert one image
#   ./make-brush-tip.sh --generate                         # synthesize samples
set -e
cd "$(dirname "$0")"
[ -d venv ] || python3 -m venv venv
source venv/bin/activate
pip install -q -r requirements.txt
python make-brush-tip.py "$@"

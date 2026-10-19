#!/usr/bin/env bash
# Starts the A-Faraway-Land editor, installing its dependencies first if they are missing.
# Uses pnpm when it is installed, otherwise npm.
set -e
cd "$(dirname "$0")/editor"

if command -v pnpm >/dev/null 2>&1; then
  PM=pnpm
elif command -v npm >/dev/null 2>&1; then
  PM=npm
else
  echo "Node.js is required (it includes npm): https://nodejs.org/" >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing editor dependencies with $PM..."
  "$PM" install
fi

exec "$PM" run dev

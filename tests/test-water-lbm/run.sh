#!/bin/bash
# run.sh — Node checks for the shallow-water references (pure compute, no deps).
# SOLVER=fv (default: the finite-volume core) or SOLVER=lbm (the lattice-Boltzmann reference).
set -e
cd "$(dirname "$0")"
echo "=== check-physics (${SOLVER:-fv}) ==="
node check-physics.js
echo
echo "=== check-steady (${SOLVER:-fv}) ==="
node check-steady.js

#!/bin/bash
# run.sh — Node guard checks for the .aland project file (pure logic, no browser).
#
# THE INVARIANT: the fetch space (projectUrl) and the write space (projectPath) are
# derived separately and converted only through writePathFromUrl. While projects live
# in the repo the two differ by a single leading slash, so a shortcut between them
# looks harmless and stays correct — right up until projects move to their own root,
# at which point writes land outside the project, the endpoint's traversal guard
# 403s, and every caller swallows it into a console.error.
set -e
cd "$(dirname "$0")"
echo "=== check-paths ==="
node check-paths.js
echo
echo "=== check-manifest ==="
node check-manifest.js
echo
echo "=== check-undo-cursor ==="
node check-undo-cursor.js
echo
echo "=== check-group-undo ==="
node check-group-undo.js
echo
echo "=== check-save-writes ==="
node check-save-writes.js

echo
echo "=== check-materials ==="
node check-materials.js

echo
echo "=== check-split-children ==="
node check-split-children.js

echo
echo "=== check-object-folders ==="
node check-object-folders.js

echo
echo "=== check-editor-scopes ==="
node check-editor-scopes.js

echo
echo "=== check-bridge-parts ==="
node check-bridge-parts.js

echo
echo "=== check-no-overrides ==="
node check-no-overrides.js

echo
echo "=== check-ui-boundary ==="
node check-ui-boundary.js

echo
echo "=== check-compile ==="
node check-compile.js

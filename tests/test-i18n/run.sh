#!/bin/bash
# test-i18n — every UI string goes through t(), every t() is in scope, and each locale keeps its
# {placeholders} and <b>/<code> tags (pure logic, no browser).
cd "$(dirname "$0")/../../editor"
node scripts/check-i18n.mjs

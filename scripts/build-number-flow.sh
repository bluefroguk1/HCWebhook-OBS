#!/bin/sh
# Rebuilds public/number-flow.js from the `number-flow` npm package (MIT).
# Usage: scripts/build-number-flow.sh [version]
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=${1:-0.6.2}
TMP=$(mktemp -d)
cd "$TMP"
npm init -y >/dev/null
npm i "number-flow@$VERSION" esbuild >/dev/null
printf "import 'number-flow'\nimport { continuous } from 'number-flow/plugins'\nwindow.NumberFlowContinuous = continuous\n" > entry.js
npx esbuild entry.js --bundle --minify --format=iife --target=chrome100 --outfile="$ROOT/public/number-flow.js"
cp node_modules/number-flow/LICENSE.md "$ROOT/public/number-flow.LICENSE.md"
echo "number-flow $VERSION bundled into public/number-flow.js"

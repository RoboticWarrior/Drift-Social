#!/usr/bin/env bash
# build.sh — produce the deployment bundle for Freebuff Sites.
#
#   1. build the React app into frontend/dist
#   2. bundle the worker (seed.json is inlined by esbuild)
#   3. assemble ./deploy with the worker, the static assets and the manifest
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/../frontend"
npm run build

cd "$HERE"
rm -rf deploy
mkdir -p deploy

echo "==> bundling worker"
npx wrangler deploy --dry-run --outdir deploy --config wrangler.toml

echo "==> copying static assets"
mkdir -p deploy/public
cp -R ../frontend/dist/. deploy/public/

cat > deploy/manifest.json <<'JSON'
{
  "entrypoint": "worker.js",
  "compatibilityDate": "2026-11-01",
  "modules": [{ "name": "worker.js", "type": "esm", "path": "./worker.js" }],
  "assetsDirectory": "./public",
  "spa": true
}
JSON

echo "==> done: serverless/deploy"
ls -lh deploy/worker.js deploy/manifest.json
du -sh deploy/public

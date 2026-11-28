#!/usr/bin/env bash
# Builds gsc-mcp.mcpb, the one-click bundle for Claude Desktop.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
node scripts/inject-client.mjs
stage="$(mktemp -d)"
cp -r dist package.json package-lock.json manifest.json README.md LICENSE "$stage/"
(cd "$stage" && npm ci --omit=dev --ignore-scripts --silent)
npx -y @anthropic-ai/mcpb@2.1.2 pack "$stage" gsc-mcp.mcpb
rm -rf "$stage"

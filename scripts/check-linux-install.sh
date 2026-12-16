#!/usr/bin/env bash
# Verifies a clean Linux (linux/amd64) install of committed HEAD in Docker,
# with no host pnpm config or store state. Catches ignored build scripts
# (ERR_PNPM_IGNORED_BUILDS) and lockfile/platform issues before pushing to CI.
#
# Usage: scripts/check-linux-install.sh [ref]   (ref defaults to HEAD)
set -euo pipefail

ref=${1:-HEAD}
repo=$(git rev-parse --show-toplevel)

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "Skipping check:linux-install: docker is not available or the daemon is not running."
  exit 0
fi

if ! git -C "$repo" diff --quiet "$ref" -- package.json pnpm-lock.yaml pnpm-workspace.yaml 2>/dev/null; then
  echo "Note: checking committed $ref (uncommitted changes to package.json, pnpm-lock.yaml, or pnpm-workspace.yaml are not included)."
fi

node_version=$(tr -d '[:space:]' < "$repo/.node-version")
image="node:${node_version}-bookworm-slim"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

git -C "$repo" archive --format=tar "$ref" | tar -x -C "$tmp"

echo "Running clean linux/amd64 install of $(git -C "$repo" rev-parse --short "$ref") in $image..."
docker run --rm --platform linux/amd64 \
  -v "$tmp:/repo" \
  -w /repo \
  "$image" \
  bash -lc 'set -euo pipefail; corepack enable; pnpm --version; pnpm install --frozen-lockfile'

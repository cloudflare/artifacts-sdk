#!/usr/bin/env bash
# Exports the committed tree at a ref, minus dev-only agent files, as a single
# orphan commit in a new directory, ready to push as the first commit of a
# fresh public repo.
# Nothing is pushed.
#
# Usage: scripts/publish-snapshot.sh <out-dir> [ref]   (ref defaults to HEAD)
# Set SNAPSHOT_CHECK to a script that takes the directory and exits non-zero
# on findings, to scan the snapshot before you publish it.
set -euo pipefail

out=${1:?usage: scripts/publish-snapshot.sh <out-dir> [ref]}
ref=${2:-HEAD}
repo=$(git rev-parse --show-toplevel)

if [ -e "$out" ] && [ -n "$(ls -A "$out" 2>/dev/null)" ]; then
  echo "$out exists and is not empty" >&2
  exit 1
fi
mkdir -p "$out"
# Absolute paths: the script changes directory below.
out=$(cd "$out" && pwd)
if [ -n "${SNAPSHOT_CHECK:-}" ] && [[ "$SNAPSHOT_CHECK" == */* ]]; then
  SNAPSHOT_CHECK="$(cd "$(dirname "$SNAPSHOT_CHECK")" && pwd)/$(basename "$SNAPSHOT_CHECK")"
fi

# Dev-only agent files that stay out of the public repo.
DEV_ONLY=(
  .agents
  AGENTS.md
  CLAUDE.md
  .claude
  .cursor
  .pi
)
excludes=()
for path in "${DEV_ONLY[@]}"; do
  excludes+=(":(exclude,top)$path")
done

# Only tracked files at the ref; no history, no untracked or ignored files.
git -C "$repo" archive --format=tar "$ref" -- . "${excludes[@]}" | tar -x -C "$out"

cd "$out"
git init -q -b main
git add -A
GIT_AUTHOR_DATE=${GIT_AUTHOR_DATE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)} \
  git commit -q -m "Initial commit"

echo "Snapshot of $(git -C "$repo" rev-parse --short "$ref") in $out: $(git ls-files | wc -l | tr -d ' ') files, $(git rev-list --count HEAD) commit"

if [ -n "${SNAPSHOT_CHECK:-}" ]; then
  "$SNAPSHOT_CHECK" "$out"
fi

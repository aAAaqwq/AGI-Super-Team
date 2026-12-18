#!/usr/bin/env bash
# Sync this skill to the Claude Code global skills directory.
# The vault copy is the source of truth; edit here, then run this script.
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
DST="${HOME}/.claude/skills/video-prompt-consistency"

mkdir -p "$DST"
rsync -a --delete --delete-excluded \
  --exclude='__pycache__' --exclude='*.pyc' \
  "$SRC/" "$DST/"

echo "synced: $SRC -> $DST"

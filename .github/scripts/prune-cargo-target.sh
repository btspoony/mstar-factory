#!/usr/bin/env bash
# Prune throwaway or re-linkable items from CARGO_TARGET_DIR before CI saves the target cache.
# Safe pruning only: never delete deps/*.rlib by mtime. Cargo does not bump mtime on reused
# .rlib/.rmeta files after extracting an archive, so a fresh-looking filter would drop live deps.
set -euo pipefail

TARGET="${CARGO_TARGET_DIR:-}"
if [ -z "$TARGET" ] || [ ! -d "$TARGET" ]; then
  echo "Cargo target directory not present; nothing to prune."
  exit 0
fi

echo "Cargo target cache before pruning:"
du -sh "$TARGET"

rm -rf \
  "$TARGET"/debug/nsh-app-* \
  "$TARGET"/runner/nsh-app-* \
  "$TARGET"/release/mstar-factory-mind
find "$TARGET" -type d -name '*.dSYM' -prune -exec rm -rf {} +
find "$TARGET" -type d \( -name describe -o -name incremental -o -name tmp \) -prune -exec rm -rf {} +

echo "Cargo target cache after pruning:"
du -sh "$TARGET"

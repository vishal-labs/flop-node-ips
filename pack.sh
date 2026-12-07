#!/usr/bin/env bash
# Package the tool for sharing: source only, no cache, results, logs, build or dependencies.
# Usage: ./pack.sh   -> get_ip-<date>.tar.gz in the parent directory
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="$(basename "$ROOT")"
OUT="$(dirname "$ROOT")/${NAME}-$(date -u +%Y%m%d).tar.gz"
FILES=(run.sh pack.sh README.md .gitignore package.json package-lock.json lib)
for f in "${FILES[@]}"; do [[ -e "$ROOT/$f" ]] || { echo "missing $f" >&2; exit 1; }; done
tar -czf "$OUT" -C "$(dirname "$ROOT")" "${FILES[@]/#/$NAME/}"
echo "wrote $OUT"
tar -tzf "$OUT"

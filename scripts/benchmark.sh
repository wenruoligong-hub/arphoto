#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
umask 077
photo="${1:-$ROOT/data/cache/demo.jpg}"
device="${2:-auto}"
output=$(mktemp -d "$ROOT/data/cache/benchmark.XXXXXXXX")
echo "Assets: $output"
PYTORCH_ENABLE_MPS_FALLBACK=1 "$PY" -m backend.app.reconstruct "$photo" "$output" --device "$device" 2>&1 | tee "$output/run.log"
cat "$output/metadata.json"

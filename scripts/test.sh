#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
fixture="$ROOT/data/cache/mediapipe-thumb-up.jpg"
if [ "${SPATIAL_SKIP_BROWSER:-0}" != 1 ]; then
  if ! printf '%s  %s\n' '5d673c081ab13b8a1812269ff57047066f9c33c07db5f4178089e8cb3fdc0291' "$fixture" | shasum -a 256 -c --status 2>/dev/null; then
    curl -fsSL --retry 3 -o "$fixture.part" https://storage.googleapis.com/mediapipe-assets/thumb_up.jpg
    printf '%s  %s\n' '5d673c081ab13b8a1812269ff57047066f9c33c07db5f4178089e8cb3fdc0291' "$fixture.part" | shasum -a 256 -c --status
    mv "$fixture.part" "$fixture"
  fi
fi
if [ -z "${SPATIAL_REAL_ASSET:-}" ] && [ -f data/jobs/jobs.sqlite ]; then
  export SPATIAL_REAL_ASSET
  SPATIAL_REAL_ASSET=$("$PY" - <<'PYTHON'
from pathlib import Path
import sqlite3
with sqlite3.connect("file:data/jobs/jobs.sqlite?mode=ro",uri=True) as db:
    row = db.execute("SELECT id FROM jobs WHERE demo=1 AND stage='completed' LIMIT 1").fetchone()
    if row:
        asset = Path("data/outputs",row[0]).resolve()
        if (asset / "metadata.json").is_file():
            print(asset)
PYTHON
)
fi
export SPATIAL_TEST_MPS="${SPATIAL_TEST_MPS:-1}"
"$PY" -m pytest -q backend/tests
npm --prefix frontend test
npm --prefix frontend run build
if [ "${SPATIAL_SKIP_BROWSER:-0}" != 1 ]; then
  (cd frontend && npm exec -- playwright install webkit)
  if ! [ -s data/connect/server.json ] || ! owned_pid "$(cat data/connect/server.pid 2>/dev/null || true)"; then
    scripts/start.sh >logs/test-start.log
  fi
  npm --prefix frontend run test:e2e
fi

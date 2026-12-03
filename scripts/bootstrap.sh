#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
umask 077
test "$(uname -s)" = Darwin && test "$(uname -m)" = arm64
command -v node >/dev/null
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)'
df -h "$ROOT"
if [ "$(df -Pk "$ROOT" | awk 'END {print $4}')" -lt 8388608 ]; then
  echo 'At least 8 GiB of free space is required.' >&2
  exit 1
fi

fetch() {
  local url="$1" dest="$2" sha="${3:-}"
  if [ -f "$dest" ] && { [ -z "$sha" ] || printf '%s  %s\n' "$sha" "$dest" | shasum -a 256 -c --status; }; then
    return
  fi
  curl -fsSL --retry 3 --connect-timeout 20 -o "$dest.part" "$url"
  if [ -n "$sha" ]; then
    printf '%s  %s\n' "$sha" "$dest.part" | shasum -a 256 -c --status
  fi
  mv "$dest.part" "$dest"
}

if ! tool_path uv >/dev/null; then
  fetch https://github.com/astral-sh/uv/releases/download/0.9.18/uv-aarch64-apple-darwin.tar.gz "$cache/uv.tar.gz"
  tar -xzf "$cache/uv.tar.gz" -C "$cache/bin" --strip-components=1
fi
if ! tool_path mkcert >/dev/null; then
  if command -v brew >/dev/null && HOMEBREW_NO_AUTO_UPDATE=1 brew install mkcert; then
    :
  else
    fetch https://github.com/FiloSottile/mkcert/releases/download/v1.4.4/mkcert-v1.4.4-darwin-arm64 "$cache/bin/mkcert"
    chmod 700 "$cache/bin/mkcert"
  fi
fi
uv=$(tool_path uv)
"$uv" python install 3.13.11
if [ ! -x "$PY" ]; then "$uv" venv --python 3.13.11 .venv; fi
sha=aed6527499ef91cba3b54c18d49a870f25947190
if [ ! -d "$cache/ml-sharp/.git" ]; then
  git clone --no-checkout --filter=blob:none https://github.com/apple-aiml-research/ml-sharp.git "$cache/ml-sharp"
fi
git -C "$cache/ml-sharp" checkout -q --detach "$sha"
(cd "$cache/ml-sharp" && "$uv" -q pip install --python "$PY" -r requirements.txt)
"$uv" -q pip install --python "$PY" -r backend/requirements.txt
"$ROOT/.venv/bin/sharp" predict --help
"$PY" scripts/host_probe.py
fetch https://ml-site.cdn-apple.com/models/sharp/sharp_2572gikvuh.pt "$cache/sharp_2572gikvuh.pt" 94211a75198c47f61fca7d739ba08a215418d8d398d48fddf023baccc24f073d
"$PY" -c 'import sys, zipfile; from pathlib import Path; p=Path(sys.argv[1]); assert zipfile.is_zipfile(p) and p.stat().st_size > 2_000_000_000' "$cache/sharp_2572gikvuh.pt"

npm --prefix frontend ci
mkdir -p frontend/public/wasm frontend/public/models
cp frontend/node_modules/@mediapipe/tasks-vision/wasm/* frontend/public/wasm/
fetch https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task "$ROOT/frontend/public/models/hand_landmarker.task" fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1
fetch 'https://images.pexels.com/photos/2662116/pexels-photo-2662116.jpeg?auto=compress&cs=tinysrgb&w=1600' "$cache/demo.jpg"
node frontend/scripts/marker.mjs
"$PY" -m backend.app.upgrade_quality

npm --prefix frontend run build
scripts/tls.sh
"$PY" -m pytest -q backend/tests
npm --prefix frontend test
"$PY" -c 'from backend.app.jobs import queue_demo; job, cached = queue_demo(); print("Example scene:", job["id"], job["stage"], "cached" if cached else "")'

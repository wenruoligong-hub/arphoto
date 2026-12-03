#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
df -h .
printf 'LAN IP: %s\n' "$(find_lan || printf 'unavailable')"
node --version
npm --prefix frontend ls --depth=0
"$PY" scripts/host_probe.py
"$PY" -c 'import fastapi, uvicorn, PIL, pillow_heif, plyfile; print("FastAPI",fastapi.__version__,"Uvicorn",uvicorn.__version__)'
ls -lh data/cache/sharp_2572gikvuh.pt frontend/dist/wasm/*.wasm frontend/dist/models/hand_landmarker.task
openssl verify -CAfile data/tls/rootCA.pem data/tls/server.pem
openssl x509 -noout -dates -in data/tls/server.pem
if [ -f data/connect/server.json ]; then
  pid=$(cat data/connect/server.pid)
  owned_pid "$pid"
  base=$("$PY" -c 'import json; print(json.load(open("data/connect/server.json"))["mobile"])')
  curl --noproxy '*' -fsS --max-time 10 --cacert data/tls/rootCA.pem "$base/api/health"
  printf '\nWASM: '
  curl --noproxy '*' -fsSI --cacert data/tls/rootCA.pem "$base/wasm/vision_wasm_internal.wasm" | awk 'tolower($1)=="content-type:"{print $2}'
  printf 'Hand model: '
  curl --noproxy '*' -fsSI --cacert data/tls/rootCA.pem "$base/models/hand_landmarker.task" | awk 'tolower($1)=="content-type:"{print $2}'
  printf 'Cross-origin request (expected 403): '
  curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' --cacert data/tls/rootCA.pem -H 'Origin: https://example.com' "$base/api/health"
else
  echo 'HTTPS is stopped. Use scripts/start.sh to check the service.'
fi

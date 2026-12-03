#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
umask 077
if [ ! -x "$PY" ] || [ ! -f frontend/dist/index.html ]; then
  echo 'Run scripts/bootstrap.sh first.' >&2
  exit 1
fi
pid_file="$ROOT/data/connect/server.pid"
state="$ROOT/data/connect/server.json"
pid=$(cat "$pid_file" 2>/dev/null || true)
if ! owned_pid "$pid"; then
  ip=$(find_lan) || { echo 'No private Wi-Fi IPv4 address found.' >&2; exit 1; }
  scripts/tls.sh "$ip"
  rm -f "$state"
  "$PY" - "$ROOT" "$ip" <<'PYTHON'
import sys
import subprocess
from pathlib import Path
root, ip = Path(sys.argv[1]), sys.argv[2]
with (root / "logs/server.log").open("ab") as log:
    child = subprocess.Popen([sys.executable, str(root / "scripts/serve.py"), ip],
                             cwd=root, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                             start_new_session=True)
(root / "data/connect/server.pid").write_text(str(child.pid))
PYTHON
fi
for _ in $(seq 1 80); do
  local_url=$("$PY" -c 'import json; print(json.load(open("data/connect/server.json"))["local"])' 2>/dev/null || true)
  if [ -n "$local_url" ] && curl --noproxy '*' -fsS --max-time 2 --cacert data/tls/rootCA.pem "$local_url/api/health" >/dev/null; then
    "$PY" - <<'PYTHON'
import json
from pathlib import Path
import qrcode
state = json.loads(Path("data/connect/server.json").read_text())
code = Path("data/tls/pairing.txt").read_text().strip()
print("Mac:", state["local"])
print("iPhone:", state["mobile"])
print("配对码:", code)
print("iPhone CA:", state["certificate"])
print("日志:", Path("logs/server.log").resolve())
qr = qrcode.QRCode(border=2)
qr.add_data(f"{state['mobile']}/#pair={code}")
qr.print_ascii(tty=False, invert=True)
PYTHON
    exit 0
  fi
  sleep .25
done
tail -n 35 logs/server.log >&2
exit 1

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$PWD"
if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi
mkdir -p data/cache/bin data/tls data/connect logs
chmod 700 data data/tls data/connect
PY="$ROOT/.venv/bin/python"
cache="$ROOT/data/cache"
find_lan() {
  if [ -n "${SPATIAL_LAN_IP:-}" ]; then
    printf '%s\n' "$SPATIAL_LAN_IP"
    return
  fi
  local interface addr
  for interface in $(networksetup -listallhardwareports | awk '/Hardware Port: (Wi-Fi|Ethernet)/{getline;print $2}') en0 en1; do
    addr=$(ipconfig getifaddr "$interface" 2>/dev/null || true)
    case "$addr" in
      10.*|192.168.*|172.*) printf '%s\n' "$addr"; return ;;
    esac
  done
  return 1
}

tool_path() {
  if command -v "$1" >/dev/null; then
    command -v "$1"
  elif [ -x "$cache/bin/$1" ]; then
    printf '%s\n' "$cache/bin/$1"
  else
    return 1
  fi
}

owned_pid() {
  case "$1" in ''|*[!0-9]*) return 1;; esac
  ps -p "$1" -o command= 2>/dev/null | grep -Fq "$ROOT/scripts/serve.py"
}

#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
pid_file="$ROOT/data/connect/server.pid"
pid=$(cat "$pid_file" 2>/dev/null || true)
if owned_pid "$pid"; then
  kill -TERM "$pid"
  for _ in $(seq 1 50); do
    if ! owned_pid "$pid"; then break; fi
    sleep .2
  done
  if owned_pid "$pid"; then
    echo "Spatial Photo PID $pid is still shutting down." >&2
    exit 1
  fi
  echo 'Spatial Photo stopped.'
else
  echo 'Spatial Photo is already stopped.'
fi
rm -f "$pid_file" "$ROOT/data/connect/server.json"

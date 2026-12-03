#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
umask 077
ip="${1:-$(find_lan)}"
test -n "$ip"
mkcert=$(tool_path mkcert)
export CAROOT="$ROOT/data/tls"
cfg="$CAROOT/san.txt"
if [ ! -f "$cfg" ] || [ "$(cat "$cfg")" != "$ip" ] ||
   ! openssl x509 -checkend 604800 -noout -in "$CAROOT/server.pem" >/dev/null 2>&1; then
  "$mkcert" -cert-file "$CAROOT/server.pem" -key-file "$CAROOT/server-key.pem" "$ip" localhost 127.0.0.1
  printf '%s\n' "$ip" > "$cfg"
fi
openssl x509 -in "$CAROOT/rootCA.pem" -outform der -out "$CAROOT/spatial-photo-ca.cer"
if [ ! -s "$CAROOT/pairing.txt" ]; then
  "$PY" -c 'import secrets; print(secrets.token_urlsafe(24))' > "$CAROOT/pairing.txt"
fi

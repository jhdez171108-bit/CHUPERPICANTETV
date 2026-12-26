#!/usr/bin/env bash
# Tunel SSH de Serveo con reconexion automatica.
# Uso: scripts/serveo-tunnel.sh <puerto_local> [subdominio]
# Requiere la clave privada en ~/.ssh/serveo_key (su publica registrada en
# https://console.serveo.net/ssh/keys).
set -u

port="${1:-8787}"
alias="${2:-}"
if [ -n "$alias" ]; then
  forward="$alias:80:127.0.0.1:$port"
else
  forward="80:127.0.0.1:$port"
fi

ssh-keygen -lf "$HOME/.ssh/serveo_key" 2>&1 || true

while true; do
  echo "[serveo] conectando ($forward)"
  ssh -i "$HOME/.ssh/serveo_key" -o IdentitiesOnly=yes -o BatchMode=yes \
    -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ExitOnForwardFailure=yes -T -R "$forward" serveo.net < /dev/null
  echo "[serveo] ssh cerrado (codigo $?), reintento en 5 s"
  sleep 5
done

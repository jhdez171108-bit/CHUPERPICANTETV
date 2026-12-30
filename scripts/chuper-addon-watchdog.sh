#!/bin/bash
# Vigila el addon de CHUPERPICANTETV cada minuto (cron de root).
# Revisa /health, que responde al instante y no depende del portal de Xuper.
# Antes miraba /manifest.json: cuando el portal tardaba 30-45 s el watchdog
# reiniciaba el addon sin necesidad y cortaba todos los canales en vivo.
set -u
URL=http://127.0.0.1:8787/health
LOG=/var/log/chuper-watchdog.log
for try in 1 2 3; do
  if curl -fsS -m 8 "$URL" -o /dev/null; then
    break
  fi
  if [ "$try" = 3 ]; then
    echo "$(date -u +%FT%TZ) addon sin respuesta en /health tras 3 intentos; reiniciando" >> "$LOG"
    systemctl restart chuper-addon
    exit 0
  fi
  sleep 4
done
m=$(date -u +%M)
if [ $((10#$m % 10)) -eq 0 ]; then
  pid=$(systemctl show -p MainPID --value chuper-addon)
  rss=$(ps -o rss= -p "$pid" 2>/dev/null | tr -d ' ')
  echo "$(date -u +%FT%TZ) ok pid=$pid rss=${rss}KB" >> "$LOG"
fi
#!/bin/bash
# Vigila el addon de CHUPERPICANTETV cada minuto (cron de root).
# - /health responde al instante y no depende del portal de Xuper.
# - Cada 10 min registra RSS del addon y memoria disponible del VPS.
# - Si la memoria disponible baja de 300 MB, suelta la cache de paginas
#   (no toca la memoria de las apps) para no llegar a quedarse sin memoria.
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
avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
if [ "$avail" -lt 300 ]; then
  sync
  echo 1 > /proc/sys/vm/drop_caches
  echo "$(date -u +%FT%TZ) memoria baja (${avail}MB disponibles); cache de paginas liberada" >> "$LOG"
fi
m=$(date -u +%M)
if [ $((10#$m % 10)) -eq 0 ]; then
  pid=$(systemctl show -p MainPID --value chuper-addon)
  rss=$(ps -o rss= -p "$pid" 2>/dev/null | tr -d ' ')
  echo "$(date -u +%FT%TZ) ok pid=$pid rss=${rss}KB mem=${avail}MB" >> "$LOG"
fi
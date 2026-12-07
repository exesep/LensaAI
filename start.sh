#!/usr/bin/env sh
# Lensa — jalankan web AI + upload foto dengan OpenCode.
set -e
cd "$(dirname "$0")"

PORT="${PORT:-8088}"
HOST="${LENSA_HOST:-127.0.0.1}"

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 tidak ditemukan. Pasang dengan: pkg install python"
  exit 1
fi

if ! command -v opencode >/dev/null 2>&1 && [ -z "$OPENCODE_BIN" ]; then
  echo "Perintah 'opencode' tidak ditemukan."
  echo "Pasang OpenCode lebih dulu, atau set OPENCODE_BIN=/path/ke/opencode."
  exit 1
fi

echo "--------------------------------------------------"
echo "Lensa — chat AI dengan foto"
if [ "$HOST" = "0.0.0.0" ] || [ "$HOST" = "::" ]; then
  IP=""
  if command -v ip >/dev/null 2>&1; then
    IP=$(ip -4 addr show 2>/dev/null | grep -oE 'inet [0-9.]+' | awk '{print $2}' | grep -v '^127\.' | head -1)
  fi
  [ -z "$IP" ] && IP="<IP-PERANGKAT>"
  echo "Di perangkat ini : http://localhost:$PORT"
  echo "Dari perangkat lain : http://$IP:$PORT"
  echo "PERINGATAN: web terbuka ke jaringan dan AI dapat menjalankan tool."
  echo "Gunakan hanya di jaringan tepercaya."
else
  echo "Buka di browser : http://localhost:$PORT"
fi
echo "Hentikan dengan Ctrl+C."
echo "--------------------------------------------------"
echo ""

exec python3 server.py --host "$HOST" --port "$PORT" "$@"

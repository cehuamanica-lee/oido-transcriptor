#!/bin/sh
# Oido en Mac o Linux (necesita python3)
cd "$(dirname "$0")" || exit 1
( sleep 1; (command -v open >/dev/null && open http://localhost:8765/) || xdg-open http://localhost:8765/ ) >/dev/null 2>&1 &
echo "Oido en http://localhost:8765/  (cierra esta ventana para salir)"
exec python3 -m http.server 8765 --bind 127.0.0.1

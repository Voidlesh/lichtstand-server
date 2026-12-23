#!/usr/bin/env bash
# Nach den Integrationstests: Kein benutzter Einladungscode darf in den Protokollen des Stapels stehen.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -s .codes.lokal ] || { echo "FEHLER: .codes.lokal fehlt oder ist leer, die Tests haben keinen Code notiert."; exit 1; }
fail=0
for container in $(docker ps -aq); do
  name=$(docker inspect -f '{{.Name}}' "$container")
  log=$(mktemp)
  docker logs "$container" > "$log" 2>&1
  echo "$name: $(wc -l < "$log") Zeilen"
  if grep -qiFf .codes.lokal "$log"; then
    echo "FEHLER: Einladungscode im Protokoll von $name"
    grep -iFf .codes.lokal "$log" | head -3 | cut -c1-600
    fail=1
  fi
  # Unsere Functions müssen dort überhaupt protokollieren, sonst beweist die Suche nichts.
  case $name in *edge_runtime*) grep -q '"event":"request"' "$log" || { echo "FEHLER: keine Zeile von log.ts in $name"; fail=1; } ;; esac
done
exit $fail

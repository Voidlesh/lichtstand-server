#!/usr/bin/env bash
# Nach den Integrationstests: Kein Code, Token oder Schlüssel der Tests und kein Inhalt darf in den
# Protokollen des Stapels stehen. Fragen, Antworten und Fehlertexte der Tests tragen
# die Marke GEHEIM-. Ein Fund nennt nur Container und Anzahl,
# sonst stünde das Geheimnis im CI-Protokoll.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Codes kommen auch klein geschrieben vor, Token nicht.
# Einladungen haben 2 x 5 Zeichen, Codes zum Verbinden 2 x 4.
grep -E '^([A-HJKMNP-Z2-9]{5}-?[A-HJKMNP-Z2-9]{5}|[A-HJKMNP-Z2-9]{4}-?[A-HJKMNP-Z2-9]{4})$' .geheim.lokal > "$work/codes" || true
grep -vxFf "$work/codes" .geheim.lokal > "$work/token" || true
sed -nE 's/^SECRET_KEY="?([^"]+)"?$/\1/p' .env.lokal > "$work/key"
sed -nE 's/^(DATA_KEY|APPLE_PRIVATE_KEY)=(.+)$/\2/p' supabase/functions/.env >> "$work/key"
[ "$(wc -l < "$work/key")" = 3 ] || { echo "FEHLER: SECRET_KEY, DATA_KEY oder APPLE_PRIVATE_KEY nicht gefunden."; exit 1; }
echo 'GEHEIM-' > "$work/inhalt"
for kind in codes token key; do
  [ -s "$work/$kind" ] || { echo "FEHLER: nichts zum Suchen ($kind), zuerst die Integrationstests laufen lassen."; exit 1; }
done
fail=0
for container in $(docker ps -aq); do
  name=$(docker inspect -f '{{.Name}}' "$container")
  log="$work/log"
  docker logs "$container" > "$log" 2>&1
  echo "$name: $(wc -l < "$log") Zeilen"
  for kind in codes token key inhalt; do
    flags=-cFf; [ $kind = codes ] && flags=-ciFf
    count=$(grep $flags "$work/$kind" "$log" || true)
    [ "$count" = 0 ] || { echo "FEHLER: $kind in $count Zeilen von $name"; fail=1; }
  done
  # Unsere Functions müssen dort überhaupt protokollieren, sonst beweist die Suche nichts.
  case $name in *edge_runtime*)
    for event in request answer anthropic_error profile_missing profile_not_deleted apple_not_revoked; do
      grep -q "\"event\":\"$event\"" "$log" || { echo "FEHLER: keine Zeile $event in $name"; fail=1; }
    done ;;
  esac
done
exit $fail

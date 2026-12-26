#!/usr/bin/env bash
# Regeln, die weder Typen noch Lint abdecken.
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
report() { echo "FEHLER: $1"; echo "$2" | sed 's/^/  /'; fail=1; }

hits=$(grep -rnE '\bconsole\b' supabase/functions scripts tests --include='*.ts' | grep -vE '^(supabase/functions/_shared/log|tests/unit/_protokoll)\.ts:|\.on\("console",')
[ -n "$hits" ] && report "Protokoll außerhalb von log.ts. Lösung: log() benutzen, in Skripten print()." "$hits"

hits=$(grep -rnE 'Deno\.(stdout|stderr)|String\((e|err|error|caught)\)|(e|err|error|caught)\.(message|stack|details|hint)\b' supabase/functions --include='*.ts')
hits+=$(grep -rn 'apiMessage' supabase/functions --include='*.ts' | grep -v '^supabase/functions/_shared/anthropic.ts:')
[ -n "$hits" ] && report "Fremder Fehlertext könnte ins Protokoll oder in eine Antwort geraten. Lösung: ApiError mit festem Code." "$hits"

hits=$(grep -rnE 'weekly_microusd|photos_per_day|mcp_read|mcp_write' supabase/functions scripts --include='*.ts' | grep -vE '^supabase/functions/_shared/quota.ts:|\baccount\.features\.')
[ -n "$hits" ] && report "Umfang außerhalb von quota.ts. Lösung: accountState() benutzen." "$hits"

hits=$(grep -rnwiE 'abo|pro|premium|subscription' supabase/functions supabase/migrations scripts seite --include='*.ts' --include='*.sql' --include='*.md' --include='*.html' --include='*.js')
[ -n "$hits" ] && report "Kein Abo und kein „Pro“ in Texten oder Feldern." "$hits"

hits=$(grep -rniE 'ende[ -]+zu[ -]+ende|end-to-end|e2ee' supabase scripts seite README.md --exclude=pruefe.sh --exclude-dir=.temp)
[ -n "$hits" ] && report "Falsches Versprechen: Der Server kann die Werte lesen. Lösung: „verschlüsselt gespeichert“." "$hits"

hits=$(grep -rnE 'sk-ant-|sb_secret_[A-Za-z0-9]|eyJ[A-Za-z0-9_-]{20,}|BEGIN [A-Z ]*PRIVATE KEY|https://[a-z0-9]{20}\.supabase\.co' . --exclude-dir=.git --exclude-dir=node_modules --exclude=pruefe.sh --exclude=.env.lokal)
[ -n "$hits" ] && report "Schlüssel oder Adresse eines echten Projekts im Repo." "$(echo "$hits" | cut -c1-80)"

hits=$(grep -nE 'uses:' .github/workflows/*.yml | grep -vE '@[0-9a-f]{40}( |$)')
[ -n "$hits" ] && report "Action ohne festen Commit. Lösung: volle SHA, Fassung als Kommentar." "$hits"

hits=$(grep -nE '"(jsr|npm):' deno.json | grep -vE '@[0-9]+\.[0-9]+\.[0-9]+(/|")')
[ -n "$hits" ] && report "Keine feste Fassung in deno.json." "$hits"

# Tabellen: RLS, Rechte und Freigabe stehen in derselben Migration.
for file in supabase/migrations/*.sql; do
  for table in $(sed -nE 's/^create table (public\.[a-z_]+).*/\1/p' "$file"); do
    grep -qF "alter table $table enable row level security" "$file" || report "RLS fehlt. Lösung: in $file einschalten." "$table"
    grep -E '^grant select, insert, update, delete on ' "$file" | grep -qw "$table" || report "service_role hat kein Recht. Lösung: grant in $file ergänzen." "$table"
  done
done

for dir in supabase/functions/*/; do
  name=$(basename "$dir")
  [ "$name" = _shared ] && continue
  [ -d "tests/functions/$name" ] && report "Test-Function im Ordner der echten. Lösung: supabase/functions/$name löschen." "$name"
  grep -A1 -F "[functions.$name]" supabase/config.toml | grep -q 'verify_jwt = false' || report "verify_jwt fehlt in config.toml." "$name"
  # Supabase will je Function eine eigene deno.json, die Fassungen müssen zur Wurzel passen.
  while read -r line; do
    grep -qF "$line" deno.json || report "Andere Fassung als in deno.json." "$name: $line"
  done < <(grep -oE '"[^"]+": "npm:[^"]+"' "$dir/deno.json")
done

[ $fail = 0 ] && echo "Alles in Ordnung."
exit $fail

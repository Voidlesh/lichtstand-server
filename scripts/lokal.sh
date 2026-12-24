#!/usr/bin/env bash
# Bereitet den lokalen Stapel für die Tests vor und startet ihn. Braucht Docker, Deno und die Supabase CLI.
# Ändert config.toml und kopiert die Test-Function dazu: nur in der CI oder in einer Wegwerf-Kopie benutzen.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${CI:-}" != true ] && [ "${1:-}" != --wegwerf ]; then
  echo "Nur in der CI oder mit --wegwerf in einer eigenen Kopie des Repos (nie auf dem Live-Server)."
  exit 1
fi

[ -f supabase/signing_keys.json ] || supabase gen signing-key --algorithm ES256
sed -i 's/^anonymous_users = 30$/anonymous_users = 1000/' supabase/config.toml
cp -r tests/functions/buchung supabase/functions/
printf '\n[functions.buchung]\nverify_jwt = false\n' >> supabase/config.toml
# Im Container heißt der Server http://kong:8000, im Token steht die äußere Adresse.
# Anthropic spielt tests/nachgestellt/anthropic.ts, erreichbar über den Rechner außerhalb des Containers.
cat > supabase/functions/.env <<EOF
AUTH_ISSUER=http://127.0.0.1:54321/auth/v1
ANTHROPIC_BASE_URL=http://host.docker.internal:8787
ANTHROPIC_API_KEY=GEHEIM-api-schluessel
AI_TIME_LIMIT_MS=4000
DATA_KEY=$(openssl rand -base64 32)
PAGE_ORIGIN=http://127.0.0.1:3000
EOF

supabase start
(umask 077 && supabase status -o env > .env.lokal)
# Am Gateway vorbei: Es reicht eine Anfrage erst weiter, wenn sie ganz da ist.
functions=$(docker ps -qf name=supabase_edge_runtime_)
ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$functions")
echo "FUNCTIONS_DIRECT=\"http://$ip:8081\"" >> .env.lokal

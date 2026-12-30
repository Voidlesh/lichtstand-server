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
sed -i 's/^anonymous_users = 30$/anonymous_users = 1000/; s/^token_refresh = 150$/token_refresh = 10000/' supabase/config.toml
cp -r tests/functions/buchung supabase/functions/
printf '\n[functions.buchung]\nverify_jwt = false\n' >> supabase/config.toml
# Den Schlüssel für Apple ohne Kopfzeilen, damit er in eine Zeile passt und pruefe.sh ihn nicht für einen echten hält.
# Im Container heißt der Server http://kong:8000, im Token steht die äußere Adresse.
# Anthropic spielt tests/nachgestellt/anthropic.ts, erreichbar über den Rechner außerhalb des Containers.
cat > supabase/functions/.env <<EOF
AUTH_ISSUER=http://127.0.0.1:54321/auth/v1
ANTHROPIC_BASE_URL=http://host.docker.internal:8787
ANTHROPIC_API_KEY=GEHEIM-api-schluessel
AI_TIME_LIMIT_MS=4000
DATA_KEY=$(openssl rand -base64 32)
PAGE_ORIGIN=http://127.0.0.1:3000
APPLE_BASE_URL=http://host.docker.internal:8788
APPLE_CLIENT_ID=de.example.lichtstand
APPLE_TEAM_ID=TEAM123456
APPLE_KEY_ID=SCHLUESSEL
APPLE_PRIVATE_KEY=$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 | grep -v -e ----- | tr -d '\n')
EOF

supabase start

# Supabase Auth holt die Schlüssel von https://appleid.apple.com. Im Netz des Stapels heißt so ein Container, der die
# Verbindung an tests/nachgestellt/apple.ts weitergibt, mit einem Zertifikat, dem nur dieser eine Auth-Container vertraut.
mkdir -p .apple.lokal
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=appleid.apple.com \
  -addext subjectAltName=DNS:appleid.apple.com -keyout .apple.lokal/key.pem -out .apple.lokal/cert.pem 2> /dev/null
cat .apple.lokal/key.pem .apple.lokal/cert.pem > .apple.lokal/server.pem
docker rm -f lichtstand-apple > /dev/null 2>&1 || true
docker run -d --name lichtstand-apple --network supabase_network_lichtstand-server \
  --network-alias appleid.apple.com --add-host host.docker.internal:host-gateway -v "$PWD/.apple.lokal:/tls:ro" \
  alpine/socat@sha256:7f9a06753033f2b7de18edc2353f2c15153413d95a039163c6db270fc7a6c3b0 \
  OPENSSL-LISTEN:443,fork,reuseaddr,cert=/tls/server.pem,verify=0 TCP:host.docker.internal:8788 > /dev/null
auth=supabase_auth_lichtstand-server
docker cp .apple.lokal/cert.pem "$auth:/etc/ssl/certs/lichtstand-apple.pem"
docker restart "$auth" > /dev/null
for attempt in $(seq 60); do
  curl -fsS --max-time 5 -o /dev/null http://127.0.0.1:54321/auth/v1/health && break
  if [ "$attempt" = 60 ]; then
    echo "FEHLER: Supabase Auth antwortet nach dem Neustart mit dem Zertifikat nicht (60 Versuche)."
    docker logs --tail 20 "$auth"
    exit 1
  fi
  sleep 0.5
done
(umask 077 && supabase status -o env > .env.lokal)

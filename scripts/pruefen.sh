#!/usr/bin/env bash
# Format, Lint, Typen und Regeln. Läuft immer ganz durch, die letzte Zeile nennt den Ausgang:
# `deno lint` endet auch bei Fehlern mit „Checked … files“.
set -euo pipefail
cd "$(dirname "$0")/.."
red=()
step() { local name=$1; shift; "$@" || red+=("$name"); }

step Format deno fmt --check
step Lint deno lint
step Typen deno check supabase/functions/{account,ai,sync,connect,mcp} scripts tests/nachgestellt tests/gegenprobe.ts \
  tests/unit tests/integration tests/seite tests/vertrag
step Regeln scripts/pruefe.sh

exec 2>&1
[ ${#red[@]} = 0 ] && echo "alles grün" && exit 0
echo "rot: ${red[*]}"
exit 1

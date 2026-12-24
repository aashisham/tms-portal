#!/usr/bin/env bash
# Runs every test against the hosted setup (Cloudflare Pages + Supabase Edge Function), on this
# computer only: Cloudflare's local Pages runtime, Supabase's edge runtime with its hosted limits,
# and a throwaway encrypted Postgres installed the same way as the real one.
# Usage (from the repository root):  bash tests/run-hosting-tests.sh
# Needs Docker and Node 20+. Does not touch the docker-compose stack, its data, or any online account.
set -euo pipefail
cd "$(dirname "$0")/.."
export WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false MSYS_NO_PATHCONV=1
EDGE_IMAGE=supabase/edge-runtime:v1.84.1
P=tms-host-test; PG=${P}-pg; PG_PORT=55440
OUT=tests/hosting-results
API_PW=throwaway-test-password-only
ROOT=$(pwd -W 2>/dev/null || pwd)
PIDS=()
stop_sites() {
  for p in "${PIDS[@]:-}"; do [ -z "$p" ] || kill "$p" 2>/dev/null || true; done
  # On Windows the servers outlive the shell that started them. Only this script's own are matched.
  if command -v powershell.exe >/dev/null; then
    powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='workerd.exe'\" | Where-Object { \$_.CommandLine -match 'wrangler' -and \$_.CommandLine -match 'hosting-results' } | ForEach-Object { taskkill /F /T /PID \$_.ProcessId }" >/dev/null 2>&1 || true
  fi
}
cleanup() {
  stop_sites
  docker rm -f -v $PG ${P}-screening ${P}-security >/dev/null 2>&1 || true
  docker network rm $P >/dev/null 2>&1 || true
}
trap cleanup EXIT
stop_sites # anything left from an interrupted run
rm -rf "$OUT"; mkdir -p "$OUT"

for d in backend frontend tests; do [ -d $d/node_modules ] || (cd $d && npm ci --no-audit --no-fund); done
(cd backend && npm run build >/dev/null && npm run build:edge >/dev/null) & B1=$!
(cd frontend && npm run build:cloudflare >/dev/null 2>&1) & B2=$!
(cd tests && npx playwright install ${CI:+--with-deps} chromium >/dev/null) & B3=$!
docker rm -f -v $PG ${P}-screening ${P}-security >/dev/null 2>&1 || true
docker network create $P >/dev/null 2>&1 || true
# A certificate authority and a server certificate signed by it, like Supabase's.
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Test CA" -keyout "$OUT/ca.key" -out "$OUT/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$PG" -keyout "$OUT/server.key" -out "$OUT/server.csr" 2>/dev/null
printf 'subjectAltName=DNS:%s\nbasicConstraints=CA:FALSE\n' "$PG" > "$OUT/server.ext"
openssl x509 -req -in "$OUT/server.csr" -CA "$OUT/ca.crt" -CAkey "$OUT/ca.key" -CAcreateserial -days 2 -extfile "$OUT/server.ext" -out "$OUT/server.crt" 2>/dev/null
docker create --name $PG --network $P -e POSTGRES_PASSWORD=owner -p 127.0.0.1:$PG_PORT:5432 --entrypoint sh postgres:16-alpine -c \
  'cp /tls.crt /s.crt; cp /tls.key /s.key; chown postgres /s.crt /s.key; chmod 600 /s.key; exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/s.crt -c ssl_key_file=/s.key' >/dev/null
docker cp "$OUT/server.crt" $PG:/tls.crt 2>/dev/null; docker cp "$OUT/server.key" $PG:/tls.key 2>/dev/null
docker start $PG >/dev/null
wait $B1; wait $B2; wait $B3
until docker exec $PG psql -h 127.0.0.1 -U postgres -c 'select 1' >/dev/null 2>&1; do sleep 1; done
PROXY_SECRET=$(openssl rand -hex 32); export CRON_SECRET=$(openssl rand -hex 32)

start() { # name, site port, function port
  local db="tms_$1" url id pw
  docker exec $PG createdb -U postgres "$db"
  (cd backend && ADMIN_DATABASE_URL="postgres://postgres:owner@127.0.0.1:$PG_PORT/$db" API_DB_PASSWORD=$API_PW DATABASE_CA_CERT= node dist/scripts/install-db.js >/dev/null)
  for f in seed demo_data; do
    { echo 'SET search_path = tms;'; cat "database/$f.sql"; } | docker exec -i $PG psql -q -v ON_ERROR_STOP=1 -U postgres -d "$db" >/dev/null
  done
  url="postgres://tms_api:$API_PW@127.0.0.1:$PG_PORT/$db"
  for id in a.sharma s.gurung p.thapa admin; do
    pw='DoctorPass!2026x'; [ $id = admin ] && pw='AdminPass!2026xx'
    (cd backend && DATABASE_URL="$url" DATABASE_CA_CERT= NEW_PASSWORD="$pw" node dist/scripts/set-password.js "$id@clinic-demo.test" >/dev/null)
  done
  docker run -d --name "${P}-$1" --network $P -p "127.0.0.1:$3:9000" \
    -v "$ROOT/supabase/functions/api:/home/deno/functions/api:ro" -v "$ROOT/tests/edge-runtime:/home/deno/main:ro" \
    -e NODE_ENV=development -e DATABASE_URL="postgres://tms_api:$API_PW@$PG:5432/$db" -e DATABASE_CA_CERT="$(cat "$OUT/ca.crt")" \
    -e DATABASE_POOL_SIZE=3 -e CORS_ORIGIN="http://localhost:$2" -e BOOKING_ALLOWED_ORIGINS=http://localhost:8080 \
    -e PROXY_SECRET="$PROXY_SECRET" -e CRON_SECRET="$CRON_SECRET" \
    $EDGE_IMAGE start --main-service /home/deno/main -p 9000 >/dev/null
  docker logs -f "${P}-$1" > "$OUT/$1-api.log" 2>&1 & PIDS+=($!)
  (cd frontend && exec npx wrangler pages dev dist --port "$2" --inspector-port $(($2 + 1000)) --compatibility-date 2026-12-01 \
    --binding API_URL="http://127.0.0.1:$3" --binding PROXY_SECRET="$PROXY_SECRET" --persist-to "../$OUT/$1-state") > "$OUT/$1-site.log" 2>&1 &
  PIDS+=($!)
}
start screening 8801 8901
start security 8802 8902
for name in screening:8801 security:8802; do
  ready=
  for i in $(seq ${START_TRIES:-40}); do curl -fs -m 5 "http://localhost:${name#*:}/api/v1/health" >/dev/null && ready=1 && break; grep -qE "boot error|event loop error|API Error" "$OUT/${name%:*}-api.log" && break; sleep 1; done
  [ -n "$ready" ] || { echo "The portal did not start:"; curl -sv -m 5 "http://localhost:${name#*:}/api/v1/health" 2>&1 | tail -n 30; tail -n 15 "$OUT/${name%:*}"-*.log; exit 1; }
done

run() { (cd tests && PORTAL_URL="http://localhost:$2" API_LOG="hosting-results/$1-api.log" node "$1.e2e.js") > "$OUT/$1.txt" 2>&1; }
STATUS=0
run screening 8801 & A=$!
run security 8802 & B=$!
wait $A || STATUS=1
wait $B || STATUS=1
(cd tests && PORTAL_URL=http://localhost:8801 EDGE_URL=http://127.0.0.1:8901 PG_CONTAINER=$PG PG_DB=tms_screening node hosting.extra.js) > "$OUT/extra.txt" 2>&1 || STATUS=1
grep -hE "^FAIL|passed$" "$OUT/screening.txt" "$OUT/security.txt" "$OUT/extra.txt" || true
[ $STATUS = 0 ] || tail -n 15 "$OUT"/*.txt
exit $STATUS

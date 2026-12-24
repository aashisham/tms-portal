#!/usr/bin/env bash
# Starts the stack with demo data, sets demo passwords, runs the security suite, then stops it.
# Usage (from the repository root):  bash tests/run-security-tests.sh
# Needs Docker, Node 20+, and a .env (cp .env.example .env, then set POSTGRES_PASSWORD).
# WARNING: this resets the local database volume. Never run it on a server with real data.
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE="docker compose -f docker-compose.yml -f docker-compose.demo.yml"

$COMPOSE down -v >/dev/null 2>&1 || true
$COMPOSE up -d --build
for i in $(seq 1 60); do curl -fs http://localhost:8080/api/v1/health >/dev/null && break; sleep 2; done

for id in a.sharma s.gurung p.thapa; do
  $COMPOSE exec -T -e NEW_PASSWORD='DoctorPass!2026x' backend node dist/scripts/set-password.js "$id@clinic-demo.test"
done
$COMPOSE exec -T -e NEW_PASSWORD='AdminPass!2026xx' backend node dist/scripts/set-password.js admin@clinic-demo.test

# The suite reads the demo OTP from the API log (development mode prints it).
( while true; do docker logs brainsway_api > tests/api.log 2>&1; sleep 0.3; done ) &
LOGGER=$!
trap 'kill $LOGGER 2>/dev/null || true; $COMPOSE down -v >/dev/null 2>&1 || true' EXIT

cd tests
npm ci --no-audit --no-fund
npx playwright install ${CI:+--with-deps} chromium
# Screening first: the security suite uses up the sign-in limits.
PORTAL_URL=http://localhost:8080 API_LOG=api.log node screening.e2e.js
PORTAL_URL=http://localhost:8080 API_LOG=api.log node security.e2e.js

#!/usr/bin/env bash
# Runs the test suite against a throwaway Postgres container (removed afterwards).
set -euo pipefail
NAME="cud-test-pg-$$"
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test -e POSTGRES_DB=test \
  -p 127.0.0.1::5432 postgres:16.15-alpine >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -U postgres -d test -h 127.0.0.1 >/dev/null 2>&1 && break
  sleep 0.5
done
PORT="$(docker port "$NAME" 5432/tcp | head -1 | sed 's/.*://')"
export TEST_DATABASE_URL="postgres://postgres:test@127.0.0.1:${PORT}/test"
node --test "${@:-test/}"

#!/usr/bin/env bash
# Start the session's own Postgres, then the runner. The database lives in
# the container and goes with it.
set -euo pipefail
PG_BIN=/usr/lib/postgresql/16/bin
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  "$PG_BIN/initdb" -D "$PGDATA" -U session --auth=trust >/dev/null
fi
"$PG_BIN/pg_ctl" -D "$PGDATA" -l "$HOME/postgres.log" -o "-k /tmp -c listen_addresses=localhost" start >/dev/null
for _ in $(seq 1 30); do
  "$PG_BIN/pg_isready" -h localhost -q && break
  sleep 1
done
createdb -h localhost -U session minerval 2>/dev/null || true
psql -h localhost -U session -d minerval -qc 'CREATE EXTENSION IF NOT EXISTS vector' || true
exec node /opt/runner/runner.mjs

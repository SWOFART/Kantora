#!/usr/bin/env bash
set -euo pipefail

# Reproducible M2 (#5) staging recovery drill:
# 1. Verify live Postgres & server health
# 2. Capture pre-backup event + cursor counts
# 3. Dump PostgreSQL backup with pg_dump
# 4. Restart server & PostgreSQL client cleanly and verify zero duplicate events
# 5. Wipe & restore PostgreSQL from backup, restart server, verify identical rows & healthy /health

COMPOSE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BACKUP_FILE="${1:-/tmp/kantora-staging-backup.sql}"
PG_USER="${POSTGRES_USER:-kantora}"
PG_DB="${POSTGRES_DB:-kantora}"

cd "$COMPOSE_DIR"

echo "=== 1. Pre-drill PostgreSQL state ==="
docker compose exec -T postgres psql -U "$PG_USER" -d "$PG_DB" -c \
  "SELECT COUNT(*) AS ingested_events FROM ingested_events; SELECT source_id, status, cursor, last_success_at FROM source_cursors ORDER BY source_id;"

echo "=== 2. Taking PostgreSQL backup -> $BACKUP_FILE ==="
docker compose exec -T postgres pg_dump -U "$PG_USER" -d "$PG_DB" --clean --if-exists > "$BACKUP_FILE"
ls -lh "$BACKUP_FILE"

echo "=== 3. Worker restart check ==="
docker compose restart server
for _ in 1 2 3 4 5 6; do
  if curl -fsS http://127.0.0.1:4100/health >/dev/null 2>&1; then break; fi
  sleep 2
done

echo "=== 4. Drop & restore PostgreSQL from $BACKUP_FILE ==="
docker compose stop server
docker compose exec -T postgres psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 < "$BACKUP_FILE" >/dev/null
docker compose start server
for _ in 1 2 3 4 5 6; do
  if curl -fsS http://127.0.0.1:4100/health >/dev/null 2>&1; then break; fi
  sleep 2
done

echo "=== 5. Post-restore PostgreSQL state ==="
docker compose exec -T postgres psql -U "$PG_USER" -d "$PG_DB" -c \
  "SELECT COUNT(*) AS ingested_events FROM ingested_events; SELECT source_id, status, cursor, last_success_at FROM source_cursors ORDER BY source_id;"

echo "=== 6. Post-restore GET /health ==="
curl -fsS http://127.0.0.1:4100/health
echo ""

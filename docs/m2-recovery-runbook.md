# Kantora M2 (#5) Durable Ingestion Worker & Staging Recovery Runbook

## 1. Architecture & Acceptance Coverage

- **Polling cadence:** Configurable via `WORKER_POLL_INTERVAL_MS` (default `60000` ms / 60s).
- **Atomic cursor + event persistence:** Every poll persists `ingested_events` (`ON CONFLICT (data_source, deduplication_key) DO NOTHING`) and updates `source_cursors` inside a single PostgreSQL `BEGIN / COMMIT` transaction via `createPgTransactionalClient(pool)` + `PostgresDurableIngestionStore`.
- **Provider failure isolation:** Sources are polled concurrently through `runIsolatedIngestionCycle` (`Promise.allSettled`) with per-request `AbortSignal.timeout` (`INGESTION_FETCH_TIMEOUT_MS`, default `15000` ms). If one feed fails, other feeds continue ingesting and `GET /health` + `GET /sources/health` report the failing source as `degraded` while preserving its last good `cursor` and `lastSuccessAt`.
- **Stale source detection:** Any source whose `ageMs = now - lastSuccessAt` exceeds `SOURCE_STALE_THRESHOLD_MS` (default `max(pollInterval * 3, 180000)` ms) is marked `freshness: "stale"` and `status: "stale"`, flipping top-level `GET /health` `status` to `"degraded"`.
- **Structured logs:** Single-line JSON events (`ingestion_cycle_started`, `ingestion_source_polled`, `ingestion_cycle_completed`) with automatic redaction of PostgreSQL URLs and bearer tokens.

## 2. Reproducible Staging Recovery Procedure

Run the automated drill script against the Docker staging stack:

```sh
./scripts/staging-recovery-drill.sh /tmp/kantora-m2-backup.sql
```

Manual step-by-step equivalent:

```sh
# 1. Inspect pre-backup durable state
docker compose exec -T postgres psql -U kantora -d kantora -c \
  "SELECT COUNT(*) AS ingested_events FROM ingested_events; SELECT source_id, status, cursor, last_success_at FROM source_cursors;"

# 2. Take a clean logical PostgreSQL backup
docker compose exec -T postgres pg_dump -U kantora -d kantora --clean --if-exists > /tmp/kantora-m2-backup.sql

# 3. Restart the worker / database client and confirm /health recovers
docker compose restart server
curl -fsS http://127.0.0.1:4100/health

# 4. Stop server, restore PostgreSQL from backup, restart server
docker compose stop server
docker compose exec -T postgres psql -U kantora -d kantora -v ON_ERROR_STOP=1 < /tmp/kantora-m2-backup.sql
docker compose start server

# 5. Confirm cursor resumption with zero duplicate events
docker compose exec -T postgres psql -U kantora -d kantora -c \
  "SELECT COUNT(*) AS ingested_events FROM ingested_events; SELECT source_id, status, cursor, last_success_at FROM source_cursors;"
curl -fsS http://127.0.0.1:4100/health
```

## 3. Recorded Staging Drill Output (`2026-12-04T22:26:07Z`)

Post-restore PostgreSQL state (identical row count and preserved cursor `2026-12-04T15:10:31.000Z` after full `pg_dump` restore and worker restart; replay logged `lastCycleInserted: 0, lastCycleDuplicates: 1`):

```text
 ingested_events
-----------------
               1

                                 source_id                                  | status  |          cursor          |      last_success_at
----------------------------------------------------------------------------+---------+--------------------------+----------------------------
 src:feed:live:coindesk_rss:https://www.coindesk.com/arc/outboundfeeds/rss/ | healthy | 2026-12-04T15:10:31.000Z | 2026-12-04 22:26:06.017+00
```

Resulting `GET /health` payload:

```json
{
  "status": "ok",
  "service": "kantora-server",
  "version": "0.1.0",
  "timestamp": "2026-12-04T22:26:07.945Z",
  "uptimeSeconds": 1,
  "stagingUrl": "https://kantora.ikodo.dev",
  "database": {
    "connected": true,
    "latencyMs": 1,
    "appliedMigrations": 2
  },
  "worker": {
    "running": true,
    "paused": false,
    "pollIntervalMs": 60000,
    "cycleCount": 1,
    "lastCycleStartedAt": "2026-12-04T22:26:06.017Z",
    "lastSuccessfulCycleAt": "2026-12-04T22:26:06.145Z",
    "lastError": null,
    "modules": {
      "research": {
        "name": "research",
        "state": "ready",
        "lastTickAt": "2026-12-04T22:26:06.017Z",
        "details": {
          "ingestedEvents": 1,
          "accountProvisioned": false,
          "accountId": null,
          "polledSources": 1,
          "healthySources": 1,
          "degradedSources": 0,
          "lastCycleInserted": 0,
          "lastCycleDuplicates": 1
        }
      },
      "trader": {
        "name": "trader",
        "state": "ready",
        "lastTickAt": "2026-12-04T22:26:06.017Z",
        "details": {
          "recordedDecisions": 0,
          "accountProvisioned": false,
          "accountId": null,
          "saucerSwapPoolVersion": "v2",
          "saucerSwapRouterId": "0.0.1414040"
        }
      },
      "treasury": {
        "name": "treasury",
        "state": "ready",
        "lastTickAt": "2026-12-04T22:26:06.017Z",
        "details": {
          "activeCommitments": 0,
          "operatorPaused": false,
          "accountProvisioned": false,
          "accountId": null
        }
      }
    }
  },
  "ingestion": {
    "staleThresholdMs": 180000,
    "summary": {
      "total": 1,
      "healthy": 1,
      "stale": 0,
      "degraded": 0
    },
    "sources": [
      {
        "sourceId": "src:feed:live:coindesk_rss:https://www.coindesk.com/arc/outboundfeeds/rss/",
        "kind": "official_feed",
        "label": "CoinDesk Official RSS",
        "status": "healthy",
        "freshness": "fresh",
        "cursor": "2026-12-04T15:10:31.000Z",
        "lastSuccessAt": "2026-12-04T22:26:06.017Z",
        "ageMs": 1928,
        "lastErrorAt": null,
        "lastErrorMessage": null
      }
    ]
  },
  "network": {
    "hederaNetwork": "testnet",
    "chainId": 296,
    "accountsProvisioned": false,
    "saucerSwapPoolVersion": "v2",
    "saucerSwapRouterId": "0.0.1414040",
    "saucerSwapRouterAddress": "0x0000000000000000000000000000000000159398",
    "saucerSwapQuoterId": "0.0.1390002",
    "saucerSwapQuoterAddress": "0x00000000000000000000000000000000001535b2"
  }
}
```

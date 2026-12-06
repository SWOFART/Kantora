# Kantora M1 Staging & Hedera Testnet Handoff

## Staging endpoints

- **Public HTTPS staging URL:** `https://kantora.kapustazh.dev`
- **Design comparison:** `https://kantora.kapustazh.dev/design-review.html`. The built web app and comparison load at the same origin as the API. Existing API routes such as `/health` remain available. The web app uses their `/api/` aliases.
- **Health check (read-only, unauthenticated):**
  ```sh
  curl -fsS https://kantora.kapustazh.dev/health
  ```
- **Public Hedera deployment manifest (zero private keys):**
  ```sh
  curl -fsS https://kantora.kapustazh.dev/manifest
  ```

### Events, decisions, and trusted sources

The public API serves live records through `GET /events`, `GET /events/{id}`,
`GET /decisions`, and `GET /decisions/{id}`. Encode IDs as path segments.
Decision reads expose status and the skip reason or action. Paid research and
settlement payloads stay in the internal record.

Set `KANTORA_ADMIN_PASSWORD` through staging secrets and sign in at `/admin` to manage sources. A server restart ends active admin sessions.
Source mutations use the admin session cookie and `X-Kantora-Admin: 1`. Public requests can read `/sources` and `/sources/links`.

## Reproducible local / staging commands

```sh
# 1. Build Docker image and start PostgreSQL + server (auto-runs migrations)
docker compose up -d --build

# 2. Run database migrations explicitly against staging PostgreSQL
docker compose run --rm migrate

# 3. Verify local health and web entrypoint
curl -fsS http://127.0.0.1:4100/health
curl -fsS http://127.0.0.1:4100/design-review.html
```

## Hedera Testnet deployment & account provisioning (Issue #2)

Public deployment metadata lives in `deployments/hedera-testnet.manifest.json` (`chainId: 296`):

- **SaucerSwap V2 SwapRouter:** `0.0.1414040` (`0x0000000000000000000000000000000000159398`)
- **SaucerSwap V2 QuoterV2:** `0.0.1390002` (`0x00000000000000000000000000000000001535b2`)
- **WHBAR:** `0.0.15058` (8 decimals)
- **USDC (Circle Testnet HTS):** `0.0.429274` (6 decimals)

Verify live contracts, tokens, balances and associations against Hedera Testnet Mirror Node:

```sh
pnpm hedera:verify
```

Provision separate `treasury`, `trader` and `research` Hedera testnet accounts (associates `WHBAR` and `USDC`, updates only public IDs in `deployments/hedera-testnet.manifest.json`, writes private keys strictly to gitignored `.env.secrets.local` with mode `0600`):

```sh
HEDERA_OPERATOR_ID=0.0.<operator> HEDERA_OPERATOR_KEY=<operator_private_key> pnpm hedera:provision
pnpm hedera:verify
```

## Cloudflare Tunnel (`kantora.ikodo.dev`)

- Tunnel config: `~/.cloudflared/kantora-staging.yml` (points `kantora.ikodo.dev` → `http://127.0.0.1:4100`)
- Required Cloudflare DNS record on `ikodo.dev`:
  `CNAME` `kantora` → `9b2c9e13-7b25-42d7-82c6-44c152298a23.cfargotunnel.com` (**Proxied**)

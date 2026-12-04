# Kantora M1 Staging & Hedera Testnet Handoff

## Staging endpoints

- **Public HTTPS staging URL:** `https://kantora.ikodo.dev`
- **Health check (read-only, unauthenticated):**
  ```sh
  curl -fsS https://kantora.ikodo.dev/health
  ```
- **Public Hedera deployment manifest (zero private keys):**
  ```sh
  curl -fsS https://kantora.ikodo.dev/manifest
  ```

## Reproducible local / staging commands

```sh
# 1. Build Docker image and start PostgreSQL + server (auto-runs migrations)
docker compose up -d --build

# 2. Run database migrations explicitly against staging PostgreSQL
docker compose run --rm migrate

# 3. Verify local health endpoint
curl -fsS http://127.0.0.1:4100/health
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

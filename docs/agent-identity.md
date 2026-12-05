# ENSv2 (Sepolia) and HCS-14 Agent Identity (#13)

Kantora publishes discoverable agent identities across **ENSv2 / ENS on Ethereum Sepolia** (`chainId: 11155111`) and **Hedera HCS-14** (`hedera-testnet`, `chainId: 296`), exposed over public read-only HTTPS:

- `GET https://kantora.ikodo.dev/agents` — active agent directory
- `GET https://kantora.ikodo.dev/agents/{ensName}` — single-agent resolution with explicit outcomes:
  - `200 OK` (`status: "resolved"`) — active agent metadata, HTTPS endpoints, x402 payment preferences, verified Hedera account bindings, and HCS-14 UAID
  - `404 Not Found` (`status: "missing"`, `reason: "ENS_NAME_NOT_FOUND"`) — unknown ENS name
  - `410 Gone` (`status: "expired"`, `reason: "ENS_NAME_EXPIRED"`) — expired ENS name (verifiable via `expired.kantora.eth`)
  - `400 Bad Request` (`status: "invalid_name"`, `reason: "INVALID_ENS_NAME"`) — malformed name
  - `503 Service Unavailable` (`status: "unavailable"`, `reason: "ENS_RPC_UNAVAILABLE"`) — upstream Sepolia RPC unreachable for an unconfigured name

## Published agent subnames

Configured in `deployments/agent-identities.json` (remappable via `ENS_ROOT_DOMAIN`):

| ENS Name | Role | HCS-14 UAID prefix |
| --- | --- | --- |
| `kantora.eth` | `orchestrator` | `uaid:aid:kantora-orchestrator;uid=kantora.eth;...` |
| `research.kantora.eth` | `research` | `uaid:aid:kantora-research;uid=research.kantora.eth;...` |
| `trader.kantora.eth` | `trader` | `uaid:aid:kantora-trader;uid=trader.kantora.eth;...` |
| `treasury.kantora.eth` | `treasury` | `uaid:aid:kantora-treasury;uid=treasury.kantora.eth;...` |

## Scoped record-update permissions

Each subname's `updatePermissions` enforces `scoped_record_updater_v1` via `checkScopedRecordUpdate()` in `packages/contracts/src/agent-identity.mts`:

- A delegated updater address can modify **only** its assigned subname and **only** keys inside its explicit whitelist (`url`, `description`, `kantora.role`, `kantora.capabilities`, `kantora.endpoints`, `kantora.payment`, `kantora.hedera.account`, `kantora.hedera.network`, `kantora.hcs14`, `kantora.expires_at`).
- Cross-subname edits, unauthorized actors, and non-delegated keys (such as ownership/controller changes) are rejected deterministically.

## Reproducible resolution & publishing commands

```sh
# 1. Resolve live from the public HTTPS staging endpoint (no credentials required)
curl -fsS https://kantora.ikodo.dev/agents
curl -fsS https://kantora.ikodo.dev/agents/research.kantora.eth
curl -i -sS https://kantora.ikodo.dev/agents/missing.kantora.eth
curl -i -sS https://kantora.ikodo.dev/agents/expired.kantora.eth

# 2. Resolve via CLI (HTTPS or live Sepolia RPC)
pnpm identity:resolve research.kantora.eth --url https://kantora.ikodo.dev
pnpm identity:resolve research.kantora.eth

# 3. Preview ENSv2 Sepolia subname + text-record publish plan (no key required)
pnpm ens:publish --dry-run

# 4. Publish ENSv2 Sepolia subnames on-chain (requires funded Sepolia owner/updater key)
ENS_ROOT_DOMAIN="<your-sepolia-domain.eth>" \
ENS_SEPOLIA_PRIVATE_KEY="<sepolia-private-key>" \
pnpm ens:publish

# 5. Preview or create Hedera Testnet HCS Decision Audit (#12) + HCS-14 Identity (#13) topics
pnpm hedera:create-topics --dry-run
HEDERA_OPERATOR_ID="0.0.<id>" HEDERA_OPERATOR_KEY="<key>" pnpm hedera:create-topics
```

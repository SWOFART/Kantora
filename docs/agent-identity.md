# Kantora agent identity on Sepolia and Hedera (#13)

Kantora registers its ENS names on Ethereum Sepolia (chain ID 11155111). The owners, account bindings and deployment names are in [agent-identities.json](../deployments/agent-identities.json) and the [Hedera testnet manifest](../deployments/hedera-testnet.manifest.json).

| ENS name | Role | Hedera testnet account |
| --- | --- | --- |
| `kantora.eth` | Orchestrator | Treasury account for project metadata |
| `research.kantora.eth` | Research | `0.0.11754703` |
| `trader.kantora.eth` | Trader | `0.0.11754702` |
| `treasury.kantora.eth` | Treasury | `0.0.11754701` |

The parent keeps its own ETH address. Kantora reads the chain-specific Hedera Testnet address first and supports the original coin type 60 bindings during migration. The DeFi payment network for x402 remains Hedera Testnet and is identified by the `kantora.payment` text record.

## Publish the Trader swap wallet

Deploy the updated reader before signing the Trader address transaction. Prepare it with `pnpm ens:publish --prepare --addresses-only`. The owner signs one transaction that sets three address records on Sepolia.

| Record | Purpose | Address |
| --- | --- | --- |
| `2147483944` | Hedera Testnet account `0.0.11754702` | `0x0000000000000000000000000000000000b35cce` |
| `2158638759` | Ethereum Sepolia swap wallet | `0xdfc925b3d2f5cc71896351b5442cd98c633badbf` |
| `60` | ETH lookup on the Sepolia ENS deployment | `0xdfc925b3d2f5cc71896351b5442cd98c633badbf` |

Confirm that `pnpm ens:publish --verify --addresses-only` reports a match and that the Trader API still returns the Hedera address with `bindings.verified: true`. Test name resolution in the intended wallet on Sepolia and compare the resulting full recipient address before using it. Wallets that resolve names only from Ethereum Mainnet can return a different result.

## Verify the ENSv2 launch

```sh
pnpm identity:resolve research.kantora.eth --onchain-only
pnpm identity:resolve trader.kantora.eth --onchain-only
pnpm identity:resolve treasury.kantora.eth --onchain-only
pnpm identity:resolve missing.kantora.eth --onchain-only
```

A missing on-chain name returns `found: false` and exits with status 1. The API also recognizes the configured `expired.kantora.eth` fixture and returns HTTP 410. After deploying the server, check the following URLs:

- [Research](https://kantora.kapustazh.dev/agents/research.kantora.eth), [Trader](https://kantora.kapustazh.dev/agents/trader.kantora.eth) and [Treasury](https://kantora.kapustazh.dev/agents/treasury.kantora.eth) should return HTTP 200 with `resolutionSource: "sepolia_ens_onchain"`.
- [Missing](https://kantora.kapustazh.dev/agents/missing.kantora.eth) should return HTTP 404 with `ENS_NAME_NOT_FOUND`.
- [Expired](https://kantora.kapustazh.dev/agents/expired.kantora.eth) should return HTTP 410 with `ENS_NAME_EXPIRED`.

## Verify the scoped updater

`research.kantora.eth` uses its own [Permissioned Resolver](https://sepolia.etherscan.io/address/0x1f5c749F284E18b1c5460f607E3FE328eA883183). Updater `0x292d3FCA76142E0C6136B934563f3A0750b633eb` holds the User role for the text key `url` on that resolver. The [confirmed Updater transaction](https://sepolia.etherscan.io/tx/0x8f4e3e06bf85a84958e4e266f58727c5aace3907ef70771886d6c27b93f974ec) writes `https://kantora.ikodo.dev` to that key.

Run `pnpm ens:publish --verify` to compare raw on-chain values with the deployment plan and simulate writes from the public Updater address, without broadcasting. The Research URL write should succeed. Changing its description or any other agent's URL should revert with `EACUnauthorizedAccountRoles`.

## Publish outstanding ENS records

Set the project's local `DATABASE_URL` first. The publishing CLI reads the shared server configuration and makes no database connection.

```sh
pnpm ens:publish --dry-run
pnpm ens:publish --prepare
```

`--dry-run` prints the expected values. `--prepare` reads each existing name's ENSv2 resolver, compares its records, simulates any updates from the owner address and prints the unsigned Sepolia transactions. A null transaction means the name already matches. Create missing names and assign their resolvers in [Sepolia ENS Explorer](https://sepolia.explorer.ens.domains/) before preparing updates.

The publication plan defaults to the staging URL and role accounts in the Hedera manifest. Confirm that the new staging endpoint is serving public HTTPS before changing the URLs in ENS.

Apply the reported changes in ENS Explorer with the owner wallet, or paste each prepared `calls` array into `multicall` on the reported resolver in Sepolia Blockscout. Alternatively, the owner can set `ENS_SEPOLIA_PRIVATE_KEY` in a local shell and run `pnpm ens:publish`. The CLI preflights updates before broadcasting and skips records that already match. Run `pnpm ens:publish --verify` again after confirmation.

## Publish and verify the Research identifier on Hedera Testnet

Research published its canonical UAID to [Hedera Testnet topic 0.0.11755628, message 1](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11755628/messages/1). The message binds `research.kantora.eth` to account `0.0.11754703`.

The UAID is derived from the [HCS-14 AID hashing rules](https://hol.org/docs/standards/hcs-14/#hash-generation), using the agent's REST profile URI as the native identifier. The Kantora registration message is a project-specific HCS payload carrying that UAID and the verified Hedera account binding. The initial rollout published descriptive IDs in [Hedera topic 0.0.11754709](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11754709/messages?order=asc&limit=2). The registration spans two chunks beginning at sequence 1. The updated plan replaces the descriptive ENS values with canonical UAIDs. The directory associates a topic and sequence with the UAID recorded in its message. A registration pinned to an agent UAID takes precedence over shared HCS environment settings.

```sh
pnpm hedera:create-topics --identity-only --dry-run
pnpm hedera:create-topics --identity-only
```

The live command requires `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` for a funded Hedera Testnet operator. It publishes only the Research identity and updates its topic and sequence in the deployment config. Set `KANTORA_HCS14_TOPIC_ID=0.0.11754709` when using the existing topic with its authorized submit key. If a replacement topic was created but the submit step failed, reuse the topic ID printed by the command. Check the returned mirror-node URL before retrying an ambiguous submission. Decode its Base64 `message` field and compare the UAID and Hedera account with the ENS records before citing the URL in Issue #13. Deploy the updated manifest with the ENSv2 server.

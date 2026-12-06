import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Interface, Wallet, dnsEncode, id, isError, namehash } from 'ethers';
import {
  SEPOLIA_CHAIN_ID,
  type AgentIdentityRecord,
} from '@kantora/contracts/agent-identity';
import { loadServerConfig } from '../config.mts';
import {
  DEFAULT_SEPOLIA_ENS_RPC_URL,
  ENS_ETH_COIN_TYPE,
  ENS_HEDERA_TESTNET_COIN_TYPE,
  ENS_SEPOLIA_COIN_TYPE,
  createAgentDirectory,
  createSepoliaEnsProvider,
  createSepoliaEnsReader,
  loadAgentIdentityDirectoryFromPath,
} from './agent-directory.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..', '..');

const RESOLVER_WRITE = new Interface([
  'function multicall(bytes[] calls) returns (bytes[])',
  'function setText(bytes name, string key, string value)',
  'function setAddress(bytes name, uint256 coinType, bytes value)',
]);

function buildTextRecords(agent: AgentIdentityRecord): ReadonlyArray<readonly [string, string]> {
  const records: Array<readonly [string, string]> = [
    ['url', agent.endpoints.baseUrl],
    ['description', agent.description],
    ['kantora.role', agent.role],
    ['kantora.capabilities', agent.capabilities.join(',')],
    ['kantora.hedera.network', agent.bindings.hederaNetwork],
    ['kantora.hcs14', agent.hcs14.uaid],
  ];
  if (agent.bindings.accountId !== null) {
    records.push(['kantora.hedera.account', agent.bindings.accountId]);
  }
  if (agent.expiresAt !== null) {
    records.push(['kantora.expires_at', agent.expiresAt]);
  }
  records.push([
    'kantora.payment',
    JSON.stringify({
      protocol: agent.paymentPreferences.protocol,
      network: agent.paymentPreferences.network,
      asset: agent.paymentPreferences.asset,
      priceBaseUnits: agent.paymentPreferences.priceBaseUnits,
    }),
  ]);
  return records;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const prepare = process.argv.includes('--prepare');
  const verify = process.argv.includes('--verify');
  const addressesOnly = process.argv.includes('--addresses-only');
  const config = loadServerConfig(REPO_ROOT);
  const directoryConfig = loadAgentIdentityDirectoryFromPath(
    resolve(REPO_ROOT, 'deployments/agent-identities.json'),
  );
  const rootDomain = process.env.ENS_ROOT_DOMAIN?.trim() || directoryConfig.rootDomain;
  const rpcUrl = process.env.ENS_SEPOLIA_RPC_URL?.trim() || DEFAULT_SEPOLIA_ENS_RPC_URL;

  const directory = createAgentDirectory({
    directory: directoryConfig,
    manifest: config.hederaManifest,
    stagingUrl: process.env.PUBLIC_STAGING_URL?.trim() || config.hederaManifest.stagingUrl,
    rootDomainOverride: rootDomain,
    hcsTopicId: process.env.KANTORA_HCS_TOPIC_ID?.trim() || null,
    hcs14TopicIdOverride: process.env.KANTORA_HCS14_TOPIC_ID?.trim() || null,
    hcs14SequenceOverride: process.env.KANTORA_HCS14_SEQUENCE?.trim() || null,
    x402FacilitatorUrl: config.research.x402FacilitatorUrl,
    x402OfferAsset: config.research.offerPaymentAsset,
    x402OfferPriceBaseUnits: config.research.offerPriceBaseUnits,
    x402RecipientAccountId: config.research.recipientAccountId,
  });

  const activeAgents = directory.listActive();
  const plan = activeAgents.map((agent) => ({
    ensName: agent.ensName,
    role: agent.role,
    node: namehash(agent.ensName),
    records: addressesOnly ? {} : Object.fromEntries(buildTextRecords(agent)),
    // The parent address is the owner’s ENS profile address.
    evmAddressBinding: agent.ensName === directory.rootDomain ? null : agent.bindings.evmAddress,
    sepoliaWalletAddress: agent.ensName === directory.rootDomain ? null :
      directoryConfig.agents.find((entry) => entry.subnameLabel !== null &&
        `${entry.subnameLabel}.${directory.rootDomain}` === agent.ensName)?.sepoliaWalletAddress ?? null,
    scopedUpdater: agent.updatePermissions.scopedUpdater,
    allowedKeys: agent.updatePermissions.allowedKeys,
  })).filter((agent) => !addressesOnly || agent.sepoliaWalletAddress !== null);

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'dry-run',
          network: 'sepolia',
          chainId: SEPOLIA_CHAIN_ID,
          rootDomain,
          registryAddress: directoryConfig.registryAddress,
          resolverAddress: directoryConfig.resolverAddress,
          plannedSubnames: plan,
        },
        null,
        2,
      ),
    );
    return;
  }

  const provider = createSepoliaEnsProvider(rpcUrl);
  const reader = createSepoliaEnsReader({ rpcUrl });
  const network = await provider.getNetwork();
  if (network.chainId !== BigInt(SEPOLIA_CHAIN_ID)) {
    throw new Error('ENS publication requires Ethereum Sepolia');
  }

  const root = await reader.lookup(rootDomain);
  const actorAddress = root.ownerAddress;
  if (actorAddress === null) {
    throw new Error(`Register ${rootDomain} in ENSv2 on Sepolia first`);
  }

  const prepared = await Promise.all(plan.map(async (agent) => {
    const current = agent.ensName === rootDomain ? root : await reader.lookup(agent.ensName);
    if (current.ownerAddress !== actorAddress || current.resolverAddress === null) {
      throw new Error(`Set up ${agent.ensName} in ENS Explorer with the root owner and an ENSv2 resolver`);
    }

    const name = dnsEncode(agent.ensName);
    const changedKeys = Object.keys(agent.records).filter((key) => current.texts[key] !== agent.records[key]);
    const calls = changedKeys.map((key) => RESOLVER_WRITE.encodeFunctionData('setText', [
      name, key, agent.records[key],
    ]));
    const addressRecords = agent.sepoliaWalletAddress === null
      ? [[ENS_ETH_COIN_TYPE, agent.evmAddressBinding, current.resolvedEvmAddress] as const]
      : [
          [ENS_HEDERA_TESTNET_COIN_TYPE, agent.evmAddressBinding, current.resolvedHederaEvmAddress] as const,
          [ENS_SEPOLIA_COIN_TYPE, agent.sepoliaWalletAddress, current.resolvedSepoliaEvmAddress] as const,
          [ENS_ETH_COIN_TYPE, agent.sepoliaWalletAddress, current.resolvedEvmAddress] as const,
        ];
    const addressChanges = addressRecords
      .filter(([, desired, actual]) => desired !== null && desired.toLowerCase() !== actual?.toLowerCase())
      .map(([coinType, address]) => ({ coinType, address }));
    for (const { coinType, address } of addressChanges) {
      calls.push(RESOLVER_WRITE.encodeFunctionData('setAddress', [name, coinType, address]));
    }
    const addressChanged = addressChanges.length > 0;

    const transaction = calls.length === 0 ? null : {
      from: actorAddress,
      to: current.resolverAddress,
      data: RESOLVER_WRITE.encodeFunctionData('multicall', [calls]),
    };
    return { ensName: agent.ensName, resolverAddress: current.resolverAddress, changedKeys, addressChanged, addressChanges, calls, transaction };
  }));

  if (verify) {
    const permissionChecks: Array<{ ensName: string; key: string; allowed: boolean; expected: boolean }> = [];
    const scopeError = id('EACUnauthorizedAccountRoles(uint256,uint256,address)').slice(0, 10);
    for (const agent of plan) {
      const updater = agent.scopedUpdater;
      if (updater === null) continue;
      for (const { ensName, resolverAddress } of prepared) {
        const keys = ensName === agent.ensName ? [...agent.allowedKeys, 'description'] : ['url'];
        for (const key of new Set(keys)) {
          const expected = ensName === agent.ensName && agent.allowedKeys.includes(key);
          const data = RESOLVER_WRITE.encodeFunctionData('setText', [
            dnsEncode(ensName), key, 'https://kantora.kapustazh.dev',
          ]);
          let allowed = true;
          try {
            await provider.call({ from: updater, to: resolverAddress, data });
          } catch (error) {
            if (!isError(error, 'CALL_EXCEPTION') || !error.data?.startsWith(scopeError)) throw error;
            allowed = false;
          }
          permissionChecks.push({ ensName, key, allowed, expected });
        }
      }
    }
    const records = prepared.map(({ ensName, changedKeys, addressChanged }) => ({
      ensName, changedKeys, addressChanged,
    }));
    const ok = records.every(({ changedKeys, addressChanged }) => changedKeys.length === 0 && !addressChanged)
      && permissionChecks.every(({ allowed, expected }) => allowed === expected);
    console.log(JSON.stringify({ ok, network: 'sepolia', records, permissionChecks }, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }

  for (const { transaction } of prepared) {
    if (transaction !== null) {
      await provider.call(transaction);
    }
  }

  if (prepare) {
    console.log(JSON.stringify({
      ok: true, mode: 'prepare', network: 'sepolia', chainId: SEPOLIA_CHAIN_ID, rootDomain, prepared,
    }, null, 2));
    return;
  }

  const privateKey = process.env.ENS_SEPOLIA_PRIVATE_KEY?.trim();
  if (!privateKey) {
    throw new Error('Use --prepare for unsigned wallet transactions, or set ENS_SEPOLIA_PRIVATE_KEY locally');
  }
  const signer = new Wallet(privateKey, provider);
  if (signer.address.toLowerCase() !== actorAddress) {
    throw new Error(`ENS_SEPOLIA_PRIVATE_KEY must belong to the ENSv2 owner of ${rootDomain}`);
  }
  const receipts: Array<{ ensName: string; txHash: string }> = [];
  for (const { ensName, transaction } of prepared) {
    if (transaction !== null) {
      const sent = await signer.sendTransaction(transaction);
      console.error(`${ensName}: ${sent.hash}`);
      await sent.wait(1, 120_000);
      receipts.push({ ensName, txHash: sent.hash });
    }
  }
  console.log(JSON.stringify({
    ok: true, network: 'sepolia', chainId: SEPOLIA_CHAIN_ID, rootDomain, actorAddress, receipts,
  }, null, 2));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
});

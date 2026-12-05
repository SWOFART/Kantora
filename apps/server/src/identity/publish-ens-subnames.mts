import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Contract, JsonRpcProvider, Wallet, id as keccakId, namehash } from 'ethers';
import {
  SEPOLIA_CHAIN_ID,
  checkScopedRecordUpdate,
  type AgentIdentityRecord,
} from '@kantora/contracts/agent-identity';
import { loadServerConfig } from '../config.mts';
import {
  DEFAULT_SEPOLIA_ENS_RPC_URL,
  createAgentDirectory,
  loadAgentIdentityDirectoryFromPath,
} from './agent-directory.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..', '..');

const ENS_REGISTRY_WRITE_ABI = [
  'function owner(bytes32 node) view returns (address)',
  'function setSubnodeRecord(bytes32 node, bytes32 label, address owner, address resolver, uint64 ttl) external',
];

const PUBLIC_RESOLVER_WRITE_ABI = [
  'function setText(bytes32 node, string key, string value) external',
  'function setAddr(bytes32 node, address a) external',
];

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
  const config = loadServerConfig(REPO_ROOT);
  const directoryConfig = loadAgentIdentityDirectoryFromPath(
    resolve(REPO_ROOT, 'deployments/agent-identities.json'),
  );
  const rootDomain = process.env.ENS_ROOT_DOMAIN?.trim() || directoryConfig.rootDomain;
  const rpcUrl = process.env.ENS_SEPOLIA_RPC_URL?.trim() || DEFAULT_SEPOLIA_ENS_RPC_URL;

  const directory = createAgentDirectory({
    directory: directoryConfig,
    manifest: config.hederaManifest,
    stagingUrl: config.publicStagingUrl,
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
    records: Object.fromEntries(buildTextRecords(agent)),
    evmAddressBinding: agent.bindings.evmAddress,
    allowedKeys: agent.updatePermissions.allowedKeys,
  }));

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

  const privateKey = process.env.ENS_SEPOLIA_PRIVATE_KEY?.trim();
  if (!privateKey) {
    throw new Error(
      'Missing ENS_SEPOLIA_PRIVATE_KEY. Set ENS_SEPOLIA_PRIVATE_KEY (Sepolia ETH owner/updater key) and ENS_ROOT_DOMAIN, or pass --dry-run.',
    );
  }

  const provider = new JsonRpcProvider(rpcUrl, SEPOLIA_CHAIN_ID, { staticNetwork: true });
  const signer = new Wallet(privateKey, provider);
  const actorAddress = await signer.getAddress();
  const registry = new Contract(directoryConfig.registryAddress, ENS_REGISTRY_WRITE_ABI, signer);
  const resolver = new Contract(directoryConfig.resolverAddress, PUBLIC_RESOLVER_WRITE_ABI, signer);
  const rootNode = namehash(rootDomain);
  const ownerFn = registry.getFunction('owner');
  const setSubnodeRecordFn = registry.getFunction('setSubnodeRecord');
  const setTextFn = resolver.getFunction('setText');
  const setAddrFn = resolver.getFunction('setAddr');

  const currentRootOwner = String((await ownerFn(rootNode)) as unknown).toLowerCase();
  const isRootOwner = currentRootOwner === actorAddress.toLowerCase();

  const receipts: Array<{ ensName: string; action: string; txHash: string }> = [];

  for (const agent of activeAgents) {
    const node = namehash(agent.ensName);
    const isSubname = agent.ensName !== rootDomain;
    if (isSubname && isRootOwner) {
      const label = agent.ensName.slice(0, -(rootDomain.length + 1));
      const delegatedOwner = agent.updatePermissions.scopedUpdater ?? actorAddress;
      const tx = (await setSubnodeRecordFn(
        rootNode,
        keccakId(label),
        delegatedOwner,
        directoryConfig.resolverAddress,
        0n,
      )) as { hash: string; wait: () => Promise<unknown> };
      await tx.wait();
      receipts.push({ ensName: agent.ensName, action: 'setSubnodeRecord', txHash: tx.hash });
    }

    for (const [key, value] of buildTextRecords(agent)) {
      if (!isRootOwner) {
        const decision = checkScopedRecordUpdate({
          targetEnsName: agent.ensName,
          actorAddress,
          delegatedEnsName: agent.ensName,
          delegatedUpdaterAddress: agent.updatePermissions.scopedUpdater,
          allowedKeys: agent.updatePermissions.allowedKeys,
          requestedKey: key,
        });
        if (!decision.allowed) {
          throw new Error(`Scoped update denied for ${agent.ensName} (${key}): ${decision.detail}`);
        }
      }
      const tx = (await setTextFn(node, key, value)) as {
        hash: string;
        wait: () => Promise<unknown>;
      };
      await tx.wait();
      receipts.push({ ensName: agent.ensName, action: `setText:${key}`, txHash: tx.hash });
    }

    if (agent.bindings.evmAddress !== null) {
      const tx = (await setAddrFn(node, agent.bindings.evmAddress)) as {
        hash: string;
        wait: () => Promise<unknown>;
      };
      await tx.wait();
      receipts.push({ ensName: agent.ensName, action: 'setAddr', txHash: tx.hash });
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        network: 'sepolia',
        chainId: SEPOLIA_CHAIN_ID,
        rootDomain,
        actorAddress,
        txCount: receipts.length,
        receipts,
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
});

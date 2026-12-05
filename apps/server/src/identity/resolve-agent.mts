import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadServerConfig } from '../config.mts';
import {
  DEFAULT_SEPOLIA_ENS_RPC_URL,
  createAgentDirectory,
  createSepoliaEnsReader,
  loadAgentIdentityDirectoryFromPath,
} from './agent-directory.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..', '..');

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let ensName = 'kantora.eth';
  let baseUrl: string | undefined;
  let onchainOnly = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args.at(i);
    if (arg === '--url') {
      const next = args.at(i + 1);
      if (next !== undefined) {
        baseUrl = next;
        i += 1;
      }
    } else if (arg === '--onchain-only') {
      onchainOnly = true;
    } else if (arg !== undefined && !arg.startsWith('--')) {
      ensName = arg;
    }
  }

  if (baseUrl !== undefined) {
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/agents/${encodeURIComponent(ensName)}`;
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(10_000) });
    const body = (await response.json()) as unknown;
    console.log(JSON.stringify({ endpoint, httpStatus: response.status, body }, null, 2));
    if (!response.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const config = loadServerConfig(REPO_ROOT);
  const directoryConfig = loadAgentIdentityDirectoryFromPath(
    resolve(REPO_ROOT, 'deployments/agent-identities.json'),
  );
  const rpcUrl = process.env.ENS_SEPOLIA_RPC_URL?.trim() || DEFAULT_SEPOLIA_ENS_RPC_URL;
  const onchainReader = createSepoliaEnsReader({
    rpcUrl,
    registryAddress: directoryConfig.registryAddress,
  });

  if (onchainOnly) {
    const result = await onchainReader.lookup(ensName);
    console.log(JSON.stringify({ ensName, rpcUrl, onchain: result }, null, 2));
    if (!result.found) {
      process.exitCode = 1;
    }
    return;
  }

  const directory = createAgentDirectory({
    directory: directoryConfig,
    manifest: config.hederaManifest,
    stagingUrl: config.publicStagingUrl,
    ...(process.env.ENS_ROOT_DOMAIN?.trim()
      ? { rootDomainOverride: process.env.ENS_ROOT_DOMAIN.trim() }
      : {}),
    hcsTopicId: process.env.KANTORA_HCS_TOPIC_ID?.trim() || null,
    hcs14TopicIdOverride: process.env.KANTORA_HCS14_TOPIC_ID?.trim() || null,
    hcs14SequenceOverride: process.env.KANTORA_HCS14_SEQUENCE?.trim() || null,
    x402FacilitatorUrl: config.research.x402FacilitatorUrl,
    x402OfferAsset: config.research.offerPaymentAsset,
    x402OfferPriceBaseUnits: config.research.offerPriceBaseUnits,
    x402RecipientAccountId: config.research.recipientAccountId,
    onchainReader,
  });

  const outcome = await directory.resolve(ensName);
  console.log(JSON.stringify(outcome, null, 2));
  if (outcome.status !== 'resolved') {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
});

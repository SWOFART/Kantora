import { readFileSync } from 'node:fs';
import { Contract, JsonRpcProvider, ZeroAddress, namehash } from 'ethers';
import {
  AGENT_IDENTITY_SCHEMA_VERSION,
  SEPOLIA_CHAIN_ID,
  formatHcs14Uaid,
  normalizeEnsName,
  parseAgentIdentityDirectory,
  type AgentEndpoints,
  type AgentIdentityDirectoryConfig,
  type AgentIdentityRecord,
  type AgentResolutionOutcome,
  type AgentRole,
  type ConfiguredAgentEntry,
} from '@kantora/contracts/agent-identity';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';

export const DEFAULT_SEPOLIA_ENS_RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';

const ENS_REGISTRY_ABI = [
  'function resolver(bytes32 node) view returns (address)',
  'function owner(bytes32 node) view returns (address)',
];

const ENS_RESOLVER_ABI = [
  'function addr(bytes32 node) view returns (address)',
  'function text(bytes32 node, string key) view returns (string)',
];

export interface OnchainEnsLookupResult {
  found: boolean;
  resolverAddress: string | null;
  ownerAddress: string | null;
  resolvedEvmAddress: string | null;
  texts: Partial<Record<string, string>>;
}

export interface EnsOnchainReader {
  lookup(ensName: string): Promise<OnchainEnsLookupResult>;
}

export interface AgentDirectoryOptions {
  directory: AgentIdentityDirectoryConfig;
  manifest: HederaDeploymentManifest;
  stagingUrl: string;
  rootDomainOverride?: string;
  hcsTopicId?: string | null;
  hcs14TopicIdOverride?: string | null;
  hcs14SequenceOverride?: string | null;
  x402FacilitatorUrl?: string;
  x402OfferAsset?: string;
  x402OfferPriceBaseUnits?: string;
  x402RecipientAccountId?: string | null;
  onchainReader?: EnsOnchainReader;
  now?: () => Date;
}

export interface AgentDirectory {
  readonly rootDomain: string;
  listActive(): AgentIdentityRecord[];
  resolve(rawEnsName: string): Promise<AgentResolutionOutcome>;
}

const ONCHAIN_TEXT_KEYS = [
  'url',
  'description',
  'kantora.role',
  'kantora.capabilities',
  'kantora.payment',
  'kantora.hedera.account',
  'kantora.hedera.network',
  'kantora.hcs14',
  'kantora.expires_at',
] as const;

export function createSepoliaEnsReader(options: {
  rpcUrl: string;
  registryAddress: string;
  timeoutMs?: number;
}): EnsOnchainReader {
  const timeoutMs = options.timeoutMs ?? 4_000;
  const provider = new JsonRpcProvider(options.rpcUrl, SEPOLIA_CHAIN_ID, {
    staticNetwork: true,
  });
  const registry = new Contract(options.registryAddress, ENS_REGISTRY_ABI, provider);

  const withTimeout = async <T,>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Sepolia ENS RPC timeout after ${String(timeoutMs)}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  return {
    async lookup(ensName: string): Promise<OnchainEnsLookupResult> {
      const node = namehash(ensName);
      const resolverFn = registry.getFunction('resolver');
      const ownerFn = registry.getFunction('owner');
      const [resolverRaw, ownerRaw] = await withTimeout(
        Promise.all([resolverFn(node) as Promise<unknown>, ownerFn(node) as Promise<unknown>]),
      );

      const resolverAddress =
        typeof resolverRaw === 'string' && resolverRaw !== ZeroAddress
          ? resolverRaw.toLowerCase()
          : null;
      const ownerAddress =
        typeof ownerRaw === 'string' && ownerRaw !== ZeroAddress ? ownerRaw.toLowerCase() : null;

      if (resolverAddress === null) {
        return {
          found: false,
          resolverAddress: null,
          ownerAddress,
          resolvedEvmAddress: null,
          texts: {},
        };
      }

      const resolver = new Contract(resolverAddress, ENS_RESOLVER_ABI, provider);
      const addrFn = resolver.getFunction('addr');
      const textFn = resolver.getFunction('text');

      const addrRaw = await withTimeout(addrFn(node) as Promise<unknown>).catch(() => null);
      const resolvedEvmAddress =
        typeof addrRaw === 'string' && addrRaw !== ZeroAddress ? addrRaw.toLowerCase() : null;

      const textEntries = await Promise.all(
        ONCHAIN_TEXT_KEYS.map(async (key) => {
          try {
            const value = await withTimeout<unknown>(textFn(node, key));
            return [key, typeof value === 'string' ? value.trim() : ''] as const;
          } catch {
            return [key, ''] as const;
          }
        }),
      );

      const texts: Record<string, string> = {};
      for (const [key, value] of textEntries) {
        if (value.length > 0) {
          texts[key] = value;
        }
      }

      const hasAnySignal = resolvedEvmAddress !== null || Object.keys(texts).length > 0;
      return {
        found: hasAnySignal,
        resolverAddress,
        ownerAddress,
        resolvedEvmAddress,
        texts,
      };
    },
  };
}

export function loadAgentIdentityDirectoryFromPath(path: string): AgentIdentityDirectoryConfig {
  const raw = readFileSync(path, 'utf8');
  return parseAgentIdentityDirectory(JSON.parse(raw) as unknown);
}

function buildEndpoints(baseUrl: string, role: AgentRole): AgentEndpoints {
  const clean = baseUrl.replace(/\/+$/, '');
  const base: AgentEndpoints = {
    baseUrl: clean,
    health: `${clean}/health`,
    manifest: `${clean}/manifest`,
    llmsTxt: `${clean}/llms.txt`,
    events: `${clean}/events`,
    decisions: `${clean}/decisions`,
    sources: `${clean}/sources`,
  };
  if (role === 'research' || role === 'orchestrator') {
    return {
      ...base,
      researchOffers: `${clean}/research/offers`,
      researchSignals: `${clean}/research/signals`,
      researchKeys: `${clean}/research/keys`,
    };
  }
  return base;
}

function resolveRoleAccount(
  manifest: HederaDeploymentManifest,
  role: AgentRole,
): { accountId: string | null; evmAddress: string | null; associatedTokenIds: readonly string[] } {
  if (role === 'research') {
    return manifest.accounts.research;
  }
  if (role === 'trader') {
    return manifest.accounts.trader;
  }
  if (role === 'treasury') {
    return manifest.accounts.treasury;
  }
  return {
    accountId: manifest.accounts.treasury.accountId ?? manifest.accounts.trader.accountId,
    evmAddress: manifest.accounts.treasury.evmAddress ?? manifest.accounts.trader.evmAddress,
    associatedTokenIds: [manifest.tokens.whbar.tokenId, manifest.tokens.usdc.tokenId],
  };
}

function fullEnsName(rootDomain: string, entry: ConfiguredAgentEntry): string {
  return entry.subnameLabel === null ? rootDomain : `${entry.subnameLabel}.${rootDomain}`;
}

function parseCapabilitiesCsv(raw: string | undefined, fallback: readonly string[]): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : fallback;
}

function parseRoleOverride(raw: string | undefined, fallback: AgentRole): AgentRole {
  if (raw === 'orchestrator' || raw === 'research' || raw === 'trader' || raw === 'treasury') {
    return raw;
  }
  return fallback;
}

export function createAgentDirectory(options: AgentDirectoryOptions): AgentDirectory {
  const now = options.now ?? (() => new Date());
  const rootDomain =
    (options.rootDomainOverride !== undefined
      ? normalizeEnsName(options.rootDomainOverride)
      : null) ?? options.directory.rootDomain;

  const entryByName = new Map<string, ConfiguredAgentEntry>();
  for (const entry of options.directory.agents) {
    entryByName.set(fullEnsName(rootDomain, entry), entry);
  }

  const buildRecord = (
    ensName: string,
    entry: ConfiguredAgentEntry,
    nowDate: Date,
    onchain?: OnchainEnsLookupResult,
  ): AgentIdentityRecord => {
    const role = parseRoleOverride(onchain?.texts['kantora.role'], entry.role);
    const baseUrl = onchain?.texts.url ?? options.stagingUrl;
    const roleAccount = resolveRoleAccount(options.manifest, role);
    const boundAccountId = onchain?.texts['kantora.hedera.account'] ?? roleAccount.accountId;
    const boundEvmAddress = onchain?.resolvedEvmAddress ?? roleAccount.evmAddress;
    const hcs14TopicId = options.hcs14TopicIdOverride ?? entry.hcs14TopicId;
    const hcs14Sequence = options.hcs14SequenceOverride ?? entry.hcs14SequenceNumber;
    const uaid =
      onchain?.texts['kantora.hcs14'] ??
      formatHcs14Uaid({
        role,
        rootDomain,
        hederaNetwork: options.manifest.network,
        accountId: boundAccountId,
      });

    return {
      schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
      ensName,
      status: 'resolved',
      resolutionSource: onchain?.found === true ? 'sepolia_ens_onchain' : 'configured_directory',
      network: {
        name: 'sepolia',
        chainId: SEPOLIA_CHAIN_ID,
        registryAddress: options.directory.registryAddress,
        resolverAddress: onchain?.resolverAddress ?? options.directory.resolverAddress,
      },
      resolvedAt: nowDate.toISOString(),
      expiresAt: onchain?.texts['kantora.expires_at'] ?? entry.expiresAt,
      role,
      displayName: entry.displayName,
      description: onchain?.texts.description ?? entry.description,
      capabilities: parseCapabilitiesCsv(onchain?.texts['kantora.capabilities'], entry.capabilities),
      endpoints: buildEndpoints(baseUrl, role),
      paymentPreferences: {
        protocol: 'x402',
        network: `hedera:${options.manifest.network}`,
        facilitatorUrl: options.x402FacilitatorUrl ?? 'https://api.testnet.blocky402.com',
        asset: options.x402OfferAsset ?? options.manifest.tokens.usdc.tokenId,
        priceBaseUnits: options.x402OfferPriceBaseUnits ?? '50000',
        recipientAccountId:
          options.x402RecipientAccountId ?? options.manifest.accounts.research.accountId,
      },
      bindings: {
        hederaNetwork: options.manifest.network,
        hederaChainId: options.manifest.chainId,
        accountId: boundAccountId,
        evmAddress: boundEvmAddress,
        associatedTokenIds: roleAccount.associatedTokenIds,
        saucerSwapRouterId: options.manifest.saucerSwap.routerId,
        hcsTopicId: options.hcsTopicId ?? null,
        accountsProvisioned: options.manifest.accountsProvisioned,
        verified: options.manifest.accountsProvisioned && boundAccountId !== null,
      },
      hcs14: {
        uaid,
        protocol: 'hcs-14',
        network: 'hedera-testnet',
        registry: options.directory.hcs14Registry,
        topicId: hcs14TopicId,
        sequenceNumber: hcs14Sequence,
        profileUri: `${baseUrl.replace(/\/+$/, '')}/agents/${encodeURIComponent(ensName)}`,
        resolutionStatus: hcs14TopicId !== null ? 'published_onchain' : 'ready_pending_topic',
      },
      updatePermissions: {
        owner: onchain?.ownerAddress ?? options.directory.ownerAddress,
        scopedUpdater: entry.scopedUpdater,
        allowedKeys: entry.allowedKeys,
        policy: 'scoped_record_updater_v1',
      },
    };
  };

  return {
    rootDomain,
    listActive(): AgentIdentityRecord[] {
      const nowDate = now();
      const active: AgentIdentityRecord[] = [];
      for (const entry of options.directory.agents) {
        if (entry.expiresAt !== null && Date.parse(entry.expiresAt) <= nowDate.getTime()) {
          continue;
        }
        const name = fullEnsName(rootDomain, entry);
        active.push(buildRecord(name, entry, nowDate));
      }
      return active;
    },

    async resolve(rawEnsName: string): Promise<AgentResolutionOutcome> {
      const nowDate = now();
      const normalized = normalizeEnsName(rawEnsName);
      if (normalized === null) {
        return {
          schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
          status: 'invalid_name',
          ensName: rawEnsName,
          resolvedAt: nowDate.toISOString(),
          reason: 'INVALID_ENS_NAME',
          message: `Invalid ENS name format: "${rawEnsName}". Expected a dotted lowercase name such as research.${rootDomain}.`,
        };
      }

      const configured = entryByName.get(normalized);
      let onchain: OnchainEnsLookupResult | undefined;
      let rpcFailed = false;

      if (options.onchainReader !== undefined) {
        try {
          onchain = await options.onchainReader.lookup(normalized);
        } catch {
          rpcFailed = true;
        }
      }

      if (onchain?.found === true) {
        const onchainExpiry = onchain.texts['kantora.expires_at'];
        const expiresAt = onchainExpiry !== undefined ? onchainExpiry : (configured?.expiresAt ?? null);
        if (expiresAt !== null) {
          const parsedExpiry = Date.parse(expiresAt);
          if (!Number.isNaN(parsedExpiry) && parsedExpiry <= nowDate.getTime()) {
            return {
              schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
              status: 'expired',
              ensName: normalized,
              network: 'sepolia',
              chainId: SEPOLIA_CHAIN_ID,
              resolvedAt: nowDate.toISOString(),
              expiredAt: expiresAt,
              reason: 'ENS_NAME_EXPIRED',
              message: `Agent ENS name "${normalized}" expired at ${expiresAt}.`,
            };
          }
        }
        const onchainDesc = onchain.texts.description;
        const template: ConfiguredAgentEntry = configured ?? {
          subnameLabel: null,
          role: 'orchestrator',
          displayName: normalized,
          description: onchainDesc !== undefined ? onchainDesc : `On-chain Sepolia ENS agent ${normalized}`,
          capabilities: ['agent-discovery'],
          expiresAt,
          scopedUpdater: null,
          allowedKeys: ['url', 'description', 'kantora.role', 'kantora.capabilities'],
          hcs14TopicId: null,
          hcs14SequenceNumber: null,
        };
        return {
          status: 'resolved',
          identity: buildRecord(normalized, template, nowDate, onchain),
        };
      }

      if (configured !== undefined) {
        if (configured.expiresAt !== null && Date.parse(configured.expiresAt) <= nowDate.getTime()) {
          return {
            schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
            status: 'expired',
            ensName: normalized,
            network: 'sepolia',
            chainId: SEPOLIA_CHAIN_ID,
            resolvedAt: nowDate.toISOString(),
            expiredAt: configured.expiresAt,
            reason: 'ENS_NAME_EXPIRED',
            message: `Agent ENS name "${normalized}" expired at ${configured.expiresAt}.`,
          };
        }
        return {
          status: 'resolved',
          identity: buildRecord(normalized, configured, nowDate),
        };
      }

      if (rpcFailed) {
        return {
          schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
          status: 'unavailable',
          ensName: normalized,
          network: 'sepolia',
          chainId: SEPOLIA_CHAIN_ID,
          resolvedAt: nowDate.toISOString(),
          reason: 'ENS_RPC_UNAVAILABLE',
          message: `Sepolia ENS RPC lookup failed for "${normalized}" and no configured Kantora identity exists.`,
        };
      }

      return {
        schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
        status: 'missing',
        ensName: normalized,
        network: 'sepolia',
        chainId: SEPOLIA_CHAIN_ID,
        resolvedAt: nowDate.toISOString(),
        reason: 'ENS_NAME_NOT_FOUND',
        message: `No Sepolia ENS record or Kantora agent identity found for "${normalized}".`,
      };
    },
  };
}

import { readFileSync } from 'node:fs';
import { Contract, FetchRequest, Interface, JsonRpcProvider, ZeroAddress, dnsEncode, isAddress, isError, namehash } from 'ethers';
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

export const SEPOLIA_UNIVERSAL_RESOLVER = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
export const ENS_ETH_COIN_TYPE = 60;
export const ENS_SEPOLIA_COIN_TYPE = 0x80000000 + SEPOLIA_CHAIN_ID;
export const ENS_HEDERA_TESTNET_COIN_TYPE = 0x80000000 + 296;
const SEPOLIA_UNIVERSAL_HELPER = '0xd453e5bdb62cc3bea84341b1e306319c8ffd7dfe';

const RECORDS = new Interface([
  'function addr(bytes32 node) view returns (address)',
  'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
  'function text(bytes32 node, string key) view returns (string)',
]);

export interface OnchainEnsLookupResult {
  found: boolean;
  resolverAddress: string | null;
  ownerAddress: string | null;
  resolvedEvmAddress: string | null;
  resolvedHederaEvmAddress?: string | null;
  resolvedSepoliaEvmAddress?: string | null;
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

export function createSepoliaEnsProvider(rpcUrl: string, timeoutMs = 4_000): JsonRpcProvider {
  const request = new FetchRequest(rpcUrl);
  request.timeout = timeoutMs;
  request.setThrottleParams({ maxAttempts: 1 });
  return new JsonRpcProvider(request, SEPOLIA_CHAIN_ID);
}

export function createSepoliaEnsReader(options: {
  rpcUrl: string;
  timeoutMs?: number;
}): EnsOnchainReader {
  const provider = createSepoliaEnsProvider(options.rpcUrl, options.timeoutMs);
  const resolve = new Contract(SEPOLIA_UNIVERSAL_RESOLVER, [
    'function resolve(bytes name, bytes data) view returns (bytes result, address resolver)',
    'error ResolverNotFound(bytes name)',
    'error UnsupportedResolverProfile(bytes4 selector)',
  ], provider).getFunction('resolve');
  const owner = new Contract(SEPOLIA_UNIVERSAL_HELPER, [
    'function findExactOwner(bytes name) view returns (address)',
  ], provider).getFunction('findExactOwner');

  return {
    async lookup(ensName: string): Promise<OnchainEnsLookupResult> {
      const node = namehash(ensName);
      const name = dnsEncode(ensName);
      const read = async (method: string, args: readonly (string | number)[]): Promise<[string, string] | null> => {
        try {
          const result = await resolve(name, RECORDS.encodeFunctionData(method, args)) as [string, string];
          const [data, resolver] = result;
          return [String(RECORDS.decodeFunctionResult(method, data)[0]), resolver];
        } catch (error) {
          if (isError(error, 'CALL_EXCEPTION') && (
            error.revert?.name === 'ResolverNotFound' ||
            error.revert?.name === 'UnsupportedResolverProfile'
          )) {
            return null;
          }
          throw error;
        }
      };
      const [ownerAddress, address, hederaAddress, sepoliaAddress, ...textRecords] = await Promise.all([
        owner(name) as Promise<string>,
        read('addr(bytes32)', [node]),
        read('addr(bytes32,uint256)', [node, ENS_HEDERA_TESTNET_COIN_TYPE]),
        read('addr(bytes32,uint256)', [node, ENS_SEPOLIA_COIN_TYPE]),
        ...ONCHAIN_TEXT_KEYS.map((key) => read('text', [node, key])),
      ]);
      const texts: OnchainEnsLookupResult['texts'] = {};
      for (const [index, key] of ONCHAIN_TEXT_KEYS.entries()) {
        const value = textRecords[index]?.[0];
        if (value !== undefined && value.trim().length > 0) {
          texts[key] = value;
        }
      }
      const normalizeAddress = (record: [string, string] | null): string | null =>
        record !== null && isAddress(record[0]) && record[0] !== ZeroAddress ? record[0].toLowerCase() : null;
      const resolvedEvmAddress = normalizeAddress(address);
      const resolvedHederaEvmAddress = normalizeAddress(hederaAddress);
      const resolvedSepoliaEvmAddress = normalizeAddress(sepoliaAddress);
      const resolverAddress = address?.[1] ?? textRecords.find((value) => value !== null)?.[1];
      return {
        found: resolvedEvmAddress !== null || resolvedHederaEvmAddress !== null ||
          resolvedSepoliaEvmAddress !== null || Object.keys(texts).length > 0,
        resolverAddress: resolverAddress?.toLowerCase() ?? null,
        ownerAddress: ownerAddress === ZeroAddress ? null : ownerAddress.toLowerCase(),
        resolvedEvmAddress,
        resolvedHederaEvmAddress,
        resolvedSepoliaEvmAddress,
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

function parseOnchainPayment(raw: string | undefined, network: string): {
  asset: string;
  priceBaseUnits: string;
} | undefined {
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (value?.protocol === 'x402' && value.network === network &&
        typeof value.asset === 'string' && value.asset.trim().length > 0 &&
        typeof value.priceBaseUnits === 'string' && /^[1-9]\d*$/.test(value.priceBaseUnits)) {
      return { asset: value.asset, priceBaseUnits: value.priceBaseUnits };
    }
  } catch {
    // Invalid payment metadata falls back to the configured offer.
  }
  return undefined;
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
    const baseUrl = onchain?.texts.url?.trim() ?? options.stagingUrl;
    const roleAccount = resolveRoleAccount(options.manifest, role);
    const boundAccountId = onchain?.texts['kantora.hedera.account'] ?? roleAccount.accountId;
    const boundEvmAddress = role === 'orchestrator'
      ? roleAccount.evmAddress
      : onchain?.resolvedHederaEvmAddress ?? onchain?.resolvedEvmAddress ?? roleAccount.evmAddress;
    const paymentNetwork = `hedera:${options.manifest.network}`;
    const payment = parseOnchainPayment(onchain?.texts['kantora.payment'], paymentNetwork);
    const uaid =
      onchain?.texts['kantora.hcs14'] ??
      formatHcs14Uaid({
        role,
        rootDomain,
        profileBaseUrl: options.stagingUrl,
      });
    let hcs14TopicId = options.hcs14TopicIdOverride ?? entry.hcs14TopicId;
    let hcs14Sequence = options.hcs14SequenceOverride ?? entry.hcs14SequenceNumber;
    if (entry.hcs14RegisteredUaid !== undefined) {
      const registrationMatches = entry.hcs14RegisteredUaid === uaid;
      hcs14TopicId = registrationMatches ? entry.hcs14TopicId : null;
      hcs14Sequence = registrationMatches ? entry.hcs14SequenceNumber : null;
    }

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
        network: paymentNetwork,
        facilitatorUrl: options.x402FacilitatorUrl ?? 'https://x402.org/facilitator',
        asset: payment?.asset ?? options.x402OfferAsset ?? options.manifest.tokens.usdc.tokenId,
        priceBaseUnits: payment?.priceBaseUnits ?? options.x402OfferPriceBaseUnits ?? '50000',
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
        verified: options.manifest.accountsProvisioned && boundAccountId !== null &&
          boundAccountId === roleAccount.accountId &&
          boundEvmAddress?.toLowerCase() === roleAccount.evmAddress?.toLowerCase(),
      },
      hcs14: {
        uaid,
        protocol: 'hcs-14',
        network: 'hedera-testnet',
        registry: options.directory.hcs14Registry,
        topicId: hcs14TopicId,
        sequenceNumber: hcs14Sequence,
        profileUri: `${baseUrl.replace(/\/+$/, '')}/agents/${encodeURIComponent(ensName)}`,
        resolutionStatus: hcs14TopicId !== null && hcs14Sequence !== null
          ? 'published_onchain'
          : 'ready_pending_topic',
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

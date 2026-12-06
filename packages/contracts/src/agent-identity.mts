import { createHash } from 'node:crypto';
import {
  canonicalizeJson,
  readEvmAddress,
  readHederaEntityId,
  readIsoUtcTimestamp,
  readNonEmptyString,
  readObject,
  readPositiveInteger,
} from './canonical-json.mts';

export const AGENT_IDENTITY_SCHEMA_VERSION = 'kantora.agent-identity.v1' as const;

export const SEPOLIA_CHAIN_ID = 11155111 as const;
export const SEPOLIA_ENS_REGISTRY_ADDRESS = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e' as const;
export const SEPOLIA_ENS_PUBLIC_RESOLVER_ADDRESS =
  '0x8FADE66B79cC9f707aB26799354482EB93a5B7dD' as const;
export const SEPOLIA_ENS_NAME_WRAPPER_ADDRESS =
  '0x0635513f179D50A207757E05759CbD106d7dFcE8' as const;

export type AgentRole = 'orchestrator' | 'research' | 'trader' | 'treasury';

export type AgentResolutionStatus =
  | 'resolved'
  | 'missing'
  | 'expired'
  | 'invalid_name'
  | 'unavailable';

export type AgentResolutionSource = 'sepolia_ens_onchain' | 'configured_directory';

export const SCOPED_UPDATER_ALLOWED_KEYS = [
  'url',
  'description',
  'kantora.role',
  'kantora.capabilities',
  'kantora.endpoints',
  'kantora.payment',
  'kantora.hedera.account',
  'kantora.hedera.network',
  'kantora.hcs14',
  'kantora.expires_at',
] as const;

export type ScopedUpdaterKey = (typeof SCOPED_UPDATER_ALLOWED_KEYS)[number];

export interface AgentEndpoints {
  baseUrl: string;
  health: string;
  manifest: string;
  llmsTxt: string;
  events: string;
  decisions: string;
  sources: string;
  researchOffers?: string;
  researchSignals?: string;
  researchKeys?: string;
}

export interface AgentPaymentPreferences {
  protocol: 'x402';
  network: string;
  facilitatorUrl: string;
  asset: string;
  priceBaseUnits: string;
  recipientAccountId: string | null;
}

export interface AgentHederaBindings {
  hederaNetwork: 'testnet';
  hederaChainId: number;
  accountId: string | null;
  evmAddress: string | null;
  associatedTokenIds: readonly string[];
  saucerSwapRouterId: string;
  hcsTopicId: string | null;
  accountsProvisioned: boolean;
  verified: boolean;
}

export interface AgentHcs14Identity {
  uaid: string;
  protocol: 'hcs-14';
  network: 'hedera-testnet';
  registry: string;
  topicId: string | null;
  sequenceNumber: string | null;
  profileUri: string;
  resolutionStatus: 'published_onchain' | 'ready_pending_topic';
}

export interface AgentUpdatePermissions {
  owner: string | null;
  scopedUpdater: string | null;
  allowedKeys: readonly string[];
  policy: 'scoped_record_updater_v1';
}

export interface AgentIdentityRecord {
  schemaVersion: typeof AGENT_IDENTITY_SCHEMA_VERSION;
  ensName: string;
  status: 'resolved';
  resolutionSource: AgentResolutionSource;
  network: {
    name: 'sepolia';
    chainId: typeof SEPOLIA_CHAIN_ID;
    registryAddress: string;
    resolverAddress: string | null;
  };
  resolvedAt: string;
  expiresAt: string | null;
  role: AgentRole;
  displayName: string;
  description: string;
  capabilities: readonly string[];
  endpoints: AgentEndpoints;
  paymentPreferences: AgentPaymentPreferences;
  bindings: AgentHederaBindings;
  hcs14: AgentHcs14Identity;
  updatePermissions: AgentUpdatePermissions;
}

export interface AgentMissingOutcome {
  schemaVersion: typeof AGENT_IDENTITY_SCHEMA_VERSION;
  status: 'missing';
  ensName: string;
  network: 'sepolia';
  chainId: typeof SEPOLIA_CHAIN_ID;
  resolvedAt: string;
  reason: 'ENS_NAME_NOT_FOUND';
  message: string;
}

export interface AgentExpiredOutcome {
  schemaVersion: typeof AGENT_IDENTITY_SCHEMA_VERSION;
  status: 'expired';
  ensName: string;
  network: 'sepolia';
  chainId: typeof SEPOLIA_CHAIN_ID;
  resolvedAt: string;
  expiredAt: string;
  reason: 'ENS_NAME_EXPIRED';
  message: string;
}

export interface AgentInvalidNameOutcome {
  schemaVersion: typeof AGENT_IDENTITY_SCHEMA_VERSION;
  status: 'invalid_name';
  ensName: string;
  resolvedAt: string;
  reason: 'INVALID_ENS_NAME';
  message: string;
}

export interface AgentUnavailableOutcome {
  schemaVersion: typeof AGENT_IDENTITY_SCHEMA_VERSION;
  status: 'unavailable';
  ensName: string;
  network: 'sepolia';
  chainId: typeof SEPOLIA_CHAIN_ID;
  resolvedAt: string;
  reason: 'ENS_RPC_UNAVAILABLE';
  message: string;
}

export type AgentResolutionOutcome =
  | { status: 'resolved'; identity: AgentIdentityRecord }
  | AgentMissingOutcome
  | AgentExpiredOutcome
  | AgentInvalidNameOutcome
  | AgentUnavailableOutcome;

export interface ConfiguredAgentEntry {
  subnameLabel: string | null;
  role: AgentRole;
  displayName: string;
  description: string;
  capabilities: readonly string[];
  expiresAt: string | null;
  scopedUpdater: string | null;
  allowedKeys: readonly string[];
  hcs14TopicId: string | null;
  hcs14SequenceNumber: string | null;
  hcs14RegisteredUaid?: string;
  sepoliaWalletAddress?: string;
}

export interface AgentIdentityDirectoryConfig {
  schemaVersion: typeof AGENT_IDENTITY_SCHEMA_VERSION;
  network: 'sepolia';
  chainId: typeof SEPOLIA_CHAIN_ID;
  rootDomain: string;
  registryAddress: string;
  resolverAddress: string;
  nameWrapperAddress: string;
  ownerAddress: string | null;
  hcs14Registry: string;
  agents: readonly ConfiguredAgentEntry[];
}

export type ScopedUpdateDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | 'EMPTY_DELEGATION'
        | 'UNAUTHORIZED_ACTOR'
        | 'SUBNAME_SCOPE_MISMATCH'
        | 'KEY_NOT_DELEGATED';
      detail: string;
    };

const VALID_ROLES = new Set<AgentRole>(['orchestrator', 'research', 'trader', 'treasury']);
const VALID_ALLOWED_KEYS = new Set<string>(SCOPED_UPDATER_ALLOWED_KEYS);
const ENS_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeEnsName(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (trimmed.length === 0 || trimmed.length > 253) {
    return null;
  }
  const labels = trimmed.split('.');
  if (labels.length < 2) {
    return null;
  }
  for (const label of labels) {
    if (!ENS_LABEL_REGEX.test(label)) {
      return null;
    }
  }
  const tld = labels.at(-1);
  if (tld === undefined || tld.length < 2 || /^\d+$/.test(tld)) {
    return null;
  }
  return labels.join('.');
}

export function formatHcs14Uaid(input: {
  role: AgentRole;
  rootDomain: string;
  profileBaseUrl?: string;
}): string {
  const domain = normalizeEnsName(input.rootDomain) ?? 'kantora.eth';
  const subname = input.role === 'orchestrator' ? domain : `${input.role}.${domain}`;
  const nativeId = new URL(`/agents/${subname}`, input.profileBaseUrl ?? 'https://kantora.ikodo.dev').href;
  const registry = 'hedera-hcs14';
  const protocol = 'rest';
  const canonical = canonicalizeJson({
    registry,
    name: subname,
    version: '1.0.0',
    protocol,
    nativeId,
    skills: [],
  });
  const digest = createHash('sha384').update(canonical).digest();
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let remaining = BigInt(`0x${digest.toString('hex')}`);
  let encoded = '';
  while (remaining > 0n) {
    encoded = alphabet[Number(remaining % 58n)] + encoded;
    remaining /= 58n;
  }
  for (const byte of digest) {
    if (byte !== 0) break;
    encoded = '1' + encoded;
  }
  return `uaid:aid:${encoded};uid=${subname};registry=${registry};proto=${protocol};nativeId=${nativeId}`;
}

export function checkScopedRecordUpdate(input: {
  targetEnsName: string;
  actorAddress: string;
  delegatedEnsName: string;
  delegatedUpdaterAddress: string | null;
  allowedKeys: readonly string[];
  requestedKey: string;
}): ScopedUpdateDecision {
  const target = normalizeEnsName(input.targetEnsName);
  const delegated = normalizeEnsName(input.delegatedEnsName);
  if (target === null || delegated === null) {
    return {
      allowed: false,
      reason: 'SUBNAME_SCOPE_MISMATCH',
      detail: 'ENS name is invalid or cannot be normalized.',
    };
  }
  if (input.delegatedUpdaterAddress === null || input.allowedKeys.length === 0) {
    return {
      allowed: false,
      reason: 'EMPTY_DELEGATION',
      detail: 'No scoped updater delegation is configured for this subname.',
    };
  }

  let actor: string;
  let delegate: string;
  try {
    actor = readEvmAddress(input.actorAddress, 'actorAddress').toLowerCase();
    delegate = readEvmAddress(input.delegatedUpdaterAddress, 'delegatedUpdaterAddress').toLowerCase();
  } catch {
    return {
      allowed: false,
      reason: 'UNAUTHORIZED_ACTOR',
      detail: 'Actor or delegated updater EVM address is malformed.',
    };
  }

  if (actor !== delegate) {
    return {
      allowed: false,
      reason: 'UNAUTHORIZED_ACTOR',
      detail: `Actor ${actor} does not match delegated updater ${delegate}.`,
    };
  }

  if (target !== delegated) {
    return {
      allowed: false,
      reason: 'SUBNAME_SCOPE_MISMATCH',
      detail: `Scoped updater for ${delegated} cannot modify ${target}.`,
    };
  }

  const key = input.requestedKey.trim();
  if (!VALID_ALLOWED_KEYS.has(key) || !input.allowedKeys.includes(key)) {
    return {
      allowed: false,
      reason: 'KEY_NOT_DELEGATED',
      detail: `Record key "${key}" is outside the delegated key set for ${delegated}.`,
    };
  }

  return { allowed: true };
}

function readOptionalEvmAddress(value: unknown, label: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return readEvmAddress(value, label).toLowerCase();
}

function readOptionalHederaId(value: unknown, label: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return readHederaEntityId(value, label);
}

function readOptionalIso(value: unknown, label: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return readIsoUtcTimestamp(value, label);
}

function parseConfiguredAgent(raw: unknown, index: number): ConfiguredAgentEntry {
  const obj = readObject(raw, `agents[${String(index)}]`);
  const rawLabel = obj.subnameLabel;
  let subnameLabel: string | null = null;
  if (rawLabel !== null && rawLabel !== undefined) {
    const labelStr = readNonEmptyString(rawLabel, `agents[${String(index)}].subnameLabel`).toLowerCase();
    if (!ENS_LABEL_REGEX.test(labelStr)) {
      throw new TypeError(`Invalid subnameLabel at agents[${String(index)}]: ${labelStr}`);
    }
    subnameLabel = labelStr;
  }

  const roleRaw = readNonEmptyString(obj.role, `agents[${String(index)}].role`);
  if (!VALID_ROLES.has(roleRaw as AgentRole)) {
    throw new TypeError(`Unsupported agent role at agents[${String(index)}]: ${roleRaw}`);
  }
  const role = roleRaw as AgentRole;

  if (!Array.isArray(obj.capabilities) || obj.capabilities.length === 0) {
    throw new TypeError(`agents[${String(index)}].capabilities must be a non-empty array`);
  }
  const capabilities = obj.capabilities.map((cap, capIndex) =>
    readNonEmptyString(cap, `agents[${String(index)}].capabilities[${String(capIndex)}]`),
  );

  if (!Array.isArray(obj.allowedKeys)) {
    throw new TypeError(`agents[${String(index)}].allowedKeys must be an array`);
  }
  const allowedKeys = obj.allowedKeys.map((key, keyIndex) => {
    const parsedKey = readNonEmptyString(
      key,
      `agents[${String(index)}].allowedKeys[${String(keyIndex)}]`,
    );
    if (!VALID_ALLOWED_KEYS.has(parsedKey)) {
      throw new TypeError(
        `Disallowed scoped updater key "${parsedKey}" at agents[${String(index)}]`,
      );
    }
    return parsedKey;
  });

  const seqRaw = obj.hcs14SequenceNumber;
  let hcs14SequenceNumber: string | null = null;
  if (seqRaw !== null && seqRaw !== undefined) {
    const str = readNonEmptyString(seqRaw, `agents[${String(index)}].hcs14SequenceNumber`);
    if (!/^[1-9]\d*$/.test(str)) {
      throw new TypeError(`Invalid hcs14SequenceNumber at agents[${String(index)}]`);
    }
    hcs14SequenceNumber = str;
  }

  return {
    subnameLabel,
    role,
    displayName: readNonEmptyString(obj.displayName, `agents[${String(index)}].displayName`),
    description: readNonEmptyString(obj.description, `agents[${String(index)}].description`),
    capabilities,
    expiresAt: readOptionalIso(obj.expiresAt, `agents[${String(index)}].expiresAt`),
    scopedUpdater: readOptionalEvmAddress(obj.scopedUpdater, `agents[${String(index)}].scopedUpdater`),
    allowedKeys,
    hcs14TopicId: readOptionalHederaId(obj.hcs14TopicId, `agents[${String(index)}].hcs14TopicId`),
    hcs14SequenceNumber,
    ...(obj.sepoliaWalletAddress === undefined ? {} : {
      sepoliaWalletAddress: readEvmAddress(obj.sepoliaWalletAddress, `agents[${String(index)}].sepoliaWalletAddress`).toLowerCase(),
    }),
    ...(obj.hcs14RegisteredUaid === undefined ? {} : {
      hcs14RegisteredUaid: readNonEmptyString(obj.hcs14RegisteredUaid, `agents[${String(index)}].hcs14RegisteredUaid`),
    }),
  };
}

export function parseAgentIdentityDirectory(input: unknown): AgentIdentityDirectoryConfig {
  const obj = readObject(input, 'agentIdentityDirectory');
  const schemaVersion = readNonEmptyString(obj.schemaVersion, 'schemaVersion');
  if (schemaVersion !== AGENT_IDENTITY_SCHEMA_VERSION) {
    throw new TypeError(`Unsupported schemaVersion: ${schemaVersion}`);
  }
  const network = readNonEmptyString(obj.network, 'network');
  if (network !== 'sepolia') {
    throw new TypeError(`Expected Sepolia ENS network, received: ${network}`);
  }
  const chainId = readPositiveInteger(obj.chainId, 'chainId');
  if (chainId !== SEPOLIA_CHAIN_ID) {
    throw new TypeError(`Expected Sepolia chainId ${String(SEPOLIA_CHAIN_ID)}, received: ${String(chainId)}`);
  }
  const rootDomainRaw = readNonEmptyString(obj.rootDomain, 'rootDomain');
  const rootDomain = normalizeEnsName(rootDomainRaw);
  if (rootDomain === null) {
    throw new TypeError(`Invalid ENS rootDomain: ${rootDomainRaw}`);
  }
  if (!Array.isArray(obj.agents) || obj.agents.length === 0) {
    throw new TypeError('agentIdentityDirectory.agents must be a non-empty array');
  }
  const agents = obj.agents.map((entry, idx) => parseConfiguredAgent(entry, idx));
  const seenLabels = new Set<string>();
  for (const agent of agents) {
    const key = agent.subnameLabel ?? '__root__';
    if (seenLabels.has(key)) {
      throw new TypeError(`Duplicate agent subnameLabel in directory: ${key}`);
    }
    seenLabels.add(key);
  }

  return {
    schemaVersion: AGENT_IDENTITY_SCHEMA_VERSION,
    network: 'sepolia',
    chainId: SEPOLIA_CHAIN_ID,
    rootDomain,
    registryAddress: readEvmAddress(obj.registryAddress, 'registryAddress').toLowerCase(),
    resolverAddress: readEvmAddress(obj.resolverAddress, 'resolverAddress').toLowerCase(),
    nameWrapperAddress: readEvmAddress(obj.nameWrapperAddress, 'nameWrapperAddress').toLowerCase(),
    ownerAddress: readOptionalEvmAddress(obj.ownerAddress, 'ownerAddress'),
    hcs14Registry: readNonEmptyString(obj.hcs14Registry, 'hcs14Registry'),
    agents,
  };
}

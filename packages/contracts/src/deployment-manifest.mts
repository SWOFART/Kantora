import {
  HEDERA_TESTNET_CHAIN_ID,
  parseHederaMarketDeployment,
  parseHederaSettlementDeployment,
  type HederaMarketDeployment,
  type HederaSettlementDeployment,
} from './hedera-market-deployment.mts';

export type AgentRoleName = 'treasury' | 'trader' | 'research';

export interface RoleAccountManifest {
  accountId: string | null;
  evmAddress: string | null;
  associatedTokenIds: string[];
  authority: string;
}

export interface TokenManifest {
  tokenId: string;
  evmAddress: string;
  symbol: string;
  decimals: number;
}

export interface HederaDeploymentManifest {
  schemaVersion: '1.0.0';
  network: 'testnet';
  chainId: typeof HEDERA_TESTNET_CHAIN_ID;
  mirrorNodeUrl: string;
  jsonRpcUrl: string;
  stagingUrl: string;
  accountsProvisioned: boolean;
  accounts: Record<AgentRoleName, RoleAccountManifest>;
  tokens: {
    whbar: TokenManifest;
    usdc: TokenManifest;
  };
  saucerSwap: {
    poolVersion: string;
    routerId: string;
    routerAddress: string;
    quoterId: string;
    quoterAddress: string;
  };
  verifiedAt: string;
}

const HEDERA_ID_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:[1-9]\d*)$/;
const EVM_ADDR_PATTERN = /^0x[\da-fA-F]{40}$/;
const ZERO_EVM_ADDR_PATTERN = /^0x0{40}$/;

function readObj(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function readStr(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${path} must be a non-empty string`);
  }
  return value;
}

function readHederaId(value: unknown, path: string): string {
  const s = readStr(value, path);
  if (!HEDERA_ID_PATTERN.test(s)) {
    throw new TypeError(`${path} must be a numeric Hedera entity ID`);
  }
  return s;
}

function readNullableHederaId(value: unknown, path: string): string | null {
  if (value === null) {
    return null;
  }
  return readHederaId(value, path);
}

function readEvmAddress(value: unknown, path: string): string {
  const s = readStr(value, path);
  if (!EVM_ADDR_PATTERN.test(s) || ZERO_EVM_ADDR_PATTERN.test(s)) {
    throw new TypeError(`${path} must be a nonzero EVM address`);
  }
  return s;
}

function readNullableEvmAddress(value: unknown, path: string): string | null {
  if (value === null) {
    return null;
  }
  return readEvmAddress(value, path);
}

function readHttpsUrl(value: unknown, path: string): string {
  const s = readStr(value, path);
  const parsed = new URL(s);
  if (parsed.protocol !== 'https:') {
    throw new TypeError(`${path} must use https`);
  }
  return s;
}

function parseRoleAccount(value: unknown, path: string): RoleAccountManifest {
  const obj = readObj(value, path);
  const tokensRaw = obj.associatedTokenIds;
  if (!Array.isArray(tokensRaw)) {
    throw new TypeError(`${path}.associatedTokenIds must be an array`);
  }
  const accountId = readNullableHederaId(obj.accountId, `${path}.accountId`);
  const evmAddress = readNullableEvmAddress(obj.evmAddress, `${path}.evmAddress`);
  if ((accountId === null) !== (evmAddress === null)) {
    throw new TypeError(`${path}.accountId and evmAddress must both be set or both null`);
  }
  return {
    accountId,
    evmAddress,
    associatedTokenIds: tokensRaw.map((id: unknown, i) =>
      readHederaId(id, `${path}.associatedTokenIds[${String(i)}]`),
    ),
    authority: readStr(obj.authority, `${path}.authority`),
  };
}

function parseToken(value: unknown, path: string): TokenManifest {
  const obj = readObj(value, path);
  const decimals = obj.decimals;
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new TypeError(`${path}.decimals must be an integer between 0 and 18`);
  }
  return {
    tokenId: readHederaId(obj.tokenId, `${path}.tokenId`),
    evmAddress: readEvmAddress(obj.evmAddress, `${path}.evmAddress`),
    symbol: readStr(obj.symbol, `${path}.symbol`),
    decimals,
  };
}

export function parseHederaDeploymentManifest(input: unknown): HederaDeploymentManifest {
  const root = readObj(input, 'manifest');
  if (root.schemaVersion !== '1.0.0') {
    throw new TypeError('manifest.schemaVersion must be 1.0.0');
  }
  if (root.network !== 'testnet') {
    throw new TypeError('manifest.network must be testnet');
  }
  if (root.chainId !== HEDERA_TESTNET_CHAIN_ID) {
    throw new TypeError('manifest.chainId must be 296');
  }
  if (typeof root.accountsProvisioned !== 'boolean') {
    throw new TypeError('manifest.accountsProvisioned must be a boolean');
  }

  const accountsObj = readObj(root.accounts, 'manifest.accounts');
  const accounts: Record<AgentRoleName, RoleAccountManifest> = {
    treasury: parseRoleAccount(accountsObj.treasury, 'manifest.accounts.treasury'),
    trader: parseRoleAccount(accountsObj.trader, 'manifest.accounts.trader'),
    research: parseRoleAccount(accountsObj.research, 'manifest.accounts.research'),
  };

  if (root.accountsProvisioned) {
    for (const role of ['treasury', 'trader', 'research'] as const) {
      if (accounts[role].accountId === null || accounts[role].evmAddress === null) {
        throw new TypeError(`manifest.accounts.${role} must be populated when accountsProvisioned is true`);
      }
    }
  }

  const tokensObj = readObj(root.tokens, 'manifest.tokens');
  const saucerObj = readObj(root.saucerSwap, 'manifest.saucerSwap');
  const poolVersion = readStr(saucerObj.poolVersion, 'manifest.saucerSwap.poolVersion');
  if (!/^v[1-9]\d*$/.test(poolVersion)) {
    throw new TypeError('manifest.saucerSwap.poolVersion must use the vN format');
  }

  return {
    schemaVersion: '1.0.0',
    network: 'testnet',
    chainId: HEDERA_TESTNET_CHAIN_ID,
    mirrorNodeUrl: readHttpsUrl(root.mirrorNodeUrl, 'manifest.mirrorNodeUrl'),
    jsonRpcUrl: readHttpsUrl(root.jsonRpcUrl, 'manifest.jsonRpcUrl'),
    stagingUrl: readHttpsUrl(root.stagingUrl, 'manifest.stagingUrl'),
    accountsProvisioned: root.accountsProvisioned,
    accounts,
    tokens: {
      whbar: parseToken(tokensObj.whbar, 'manifest.tokens.whbar'),
      usdc: parseToken(tokensObj.usdc, 'manifest.tokens.usdc'),
    },
    saucerSwap: {
      poolVersion,
      routerId: readHederaId(saucerObj.routerId, 'manifest.saucerSwap.routerId'),
      routerAddress: readEvmAddress(saucerObj.routerAddress, 'manifest.saucerSwap.routerAddress'),
      quoterId: readHederaId(saucerObj.quoterId, 'manifest.saucerSwap.quoterId'),
      quoterAddress: readEvmAddress(saucerObj.quoterAddress, 'manifest.saucerSwap.quoterAddress'),
    },
    verifiedAt: readStr(root.verifiedAt, 'manifest.verifiedAt'),
  };
}

export function toHederaMarketDeployment(manifest: HederaDeploymentManifest): HederaMarketDeployment {
  const { trader } = manifest.accounts;
  if (trader.accountId === null || trader.evmAddress === null) {
    throw new Error('Trader account must be provisioned before converting to HederaMarketDeployment');
  }
  return parseHederaMarketDeployment({
    chainId: manifest.chainId,
    accounts: {
      trader: {
        accountId: trader.accountId,
        evmAddress: trader.evmAddress,
        associatedTokenIds: trader.associatedTokenIds,
      },
    },
    saucerSwap: {
      poolVersion: manifest.saucerSwap.poolVersion,
      routerAddress: manifest.saucerSwap.routerAddress,
      quoterAddress: manifest.saucerSwap.quoterAddress,
    },
  });
}

export function toHederaSettlementDeployment(manifest: HederaDeploymentManifest): HederaSettlementDeployment {
  if (!manifest.accountsProvisioned) {
    throw new Error('Treasury, Trader and Research accounts must be provisioned before settlement');
  }
  return parseHederaSettlementDeployment(manifest);
}

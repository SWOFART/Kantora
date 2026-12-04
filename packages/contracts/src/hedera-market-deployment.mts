import { normalizeChainAddress, readEvmAddress, readHederaEntityId, readObject } from './canonical-json.mts';

export const HEDERA_TESTNET_CHAIN_ID = 296;

interface HederaDeploymentAccount {
  accountId: string;
  evmAddress: string;
  associatedTokenIds: string[];
}

export interface HederaMarketDeployment {
  chainId: typeof HEDERA_TESTNET_CHAIN_ID;
  accounts: {
    trader: HederaDeploymentAccount;
  };
  saucerSwap: {
    poolVersion: string;
    routerAddress: string;
    quoterAddress?: string;
  };
}

export interface HederaSettlementDeployment extends HederaMarketDeployment {
  accounts: HederaMarketDeployment['accounts'] & {
    treasury: HederaDeploymentAccount;
    research: HederaDeploymentAccount;
  };
}

function readDeploymentAccount(value: unknown, path: string): HederaDeploymentAccount {
  const account = readObject(value, path);
  const tokenIds = account.associatedTokenIds;
  if (!Array.isArray(tokenIds)) {
    throw new TypeError(`${path}.associatedTokenIds must be an array`);
  }

  return {
    accountId: readHederaEntityId(account.accountId, `${path}.accountId`),
    evmAddress: readEvmAddress(account.evmAddress, `${path}.evmAddress`),
    associatedTokenIds: Array.from(tokenIds, (tokenId: unknown, index) =>
      readHederaEntityId(tokenId, `${path}.associatedTokenIds[${String(index)}]`),
    ),
  };
}

export function parseHederaMarketDeployment(input: unknown): HederaMarketDeployment {
  const manifest = readObject(input, 'deployment');
  if (manifest.chainId !== HEDERA_TESTNET_CHAIN_ID) {
    throw new TypeError('chainId must be 296 for Hedera testnet');
  }

  const accounts = readObject(manifest.accounts, 'accounts');
  const trader = readDeploymentAccount(accounts.trader, 'accounts.trader');

  const saucerSwap = readObject(manifest.saucerSwap, 'saucerSwap');
  const { poolVersion, quoterAddress } = saucerSwap;
  if (typeof poolVersion !== 'string' || !/^v[1-9]\d*$/.test(poolVersion)) {
    throw new TypeError('saucerSwap.poolVersion must use the vN format');
  }

  return {
    chainId: HEDERA_TESTNET_CHAIN_ID,
    accounts: { trader },
    saucerSwap: {
      poolVersion,
      routerAddress: readEvmAddress(saucerSwap.routerAddress, 'saucerSwap.routerAddress'),
      ...(quoterAddress === undefined
        ? {}
        : { quoterAddress: readEvmAddress(quoterAddress, 'saucerSwap.quoterAddress') }),
    },
  };
}

export function parseHederaSettlementDeployment(input: unknown): HederaSettlementDeployment {
  const market = parseHederaMarketDeployment(input);
  const manifest = readObject(input, 'deployment');
  const accounts = readObject(manifest.accounts, 'accounts');
  const treasury = readDeploymentAccount(accounts.treasury, 'accounts.treasury');
  const research = readDeploymentAccount(accounts.research, 'accounts.research');
  const roles = [market.accounts.trader, treasury, research];

  if (new Set(roles.map(({ accountId }) => accountId)).size !== roles.length
    || new Set(roles.map(({ evmAddress }) => normalizeChainAddress(evmAddress))).size !== roles.length) {
    throw new TypeError('Treasury, Trader and Research must use distinct accounts');
  }

  return { ...market, accounts: { ...market.accounts, treasury, research } };
}

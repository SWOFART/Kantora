export const HEDERA_TESTNET_CHAIN_ID = 296;

export interface HederaMarketDeployment {
  chainId: typeof HEDERA_TESTNET_CHAIN_ID;
  accounts: {
    trader: {
      accountId: string;
      evmAddress: string;
      associatedTokenIds: string[];
    };
  };
  saucerSwap: {
    poolVersion: string;
    routerAddress: string;
    quoterAddress?: string;
  };
}

function readObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function readHederaId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:[1-9]\d*)$/.test(value)) {
    throw new TypeError(`${path} must be a numeric Hedera entity ID`);
  }
  return value;
}

function readEvmAddress(value: unknown, path: string): string {
  if (typeof value !== 'string' || !/^0x[\da-fA-F]{40}$/.test(value) || /^0x0{40}$/.test(value)) {
    throw new TypeError(`${path} must be a nonzero EVM address`);
  }
  return value;
}

export function parseHederaMarketDeployment(input: unknown): HederaMarketDeployment {
  const manifest = readObject(input, 'deployment');
  if (manifest.chainId !== HEDERA_TESTNET_CHAIN_ID) {
    throw new TypeError('chainId must be 296 for Hedera testnet');
  }

  const accounts = readObject(manifest.accounts, 'accounts');
  const trader = readObject(accounts.trader, 'accounts.trader');
  const tokenIds = trader.associatedTokenIds;
  if (!Array.isArray(tokenIds)) {
    throw new TypeError('accounts.trader.associatedTokenIds must be an array');
  }

  const saucerSwap = readObject(manifest.saucerSwap, 'saucerSwap');
  const { poolVersion, quoterAddress } = saucerSwap;
  if (typeof poolVersion !== 'string' || !/^v[1-9]\d*$/.test(poolVersion)) {
    throw new TypeError('saucerSwap.poolVersion must use the vN format');
  }

  return {
    chainId: HEDERA_TESTNET_CHAIN_ID,
    accounts: {
      trader: {
        accountId: readHederaId(trader.accountId, 'accounts.trader.accountId'),
        evmAddress: readEvmAddress(trader.evmAddress, 'accounts.trader.evmAddress'),
        associatedTokenIds: Array.from(tokenIds, (tokenId: unknown, index) =>
          readHederaId(tokenId, `accounts.trader.associatedTokenIds[${String(index)}]`),
        ),
      },
    },
    saucerSwap: {
      poolVersion,
      routerAddress: readEvmAddress(saucerSwap.routerAddress, 'saucerSwap.routerAddress'),
      ...(quoterAddress === undefined
        ? {}
        : { quoterAddress: readEvmAddress(quoterAddress, 'saucerSwap.quoterAddress') }),
    },
  };
}

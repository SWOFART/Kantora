import {
  normalizeChainAddress,
  readHttpUrl,
  readIsoUtcTimestamp,
  readWalletOrTokenAddress,
} from '../../../../packages/contracts/src/canonical-json.mts';
import type { EventAssetRef, KantoraEvent } from '../../../../packages/contracts/src/events.mts';
import type { WalletSource } from '../../../../packages/contracts/src/trusted-sources.mts';
import type { DurableIngestionStore } from './event-store.mts';
import type { SourcePollOutcome } from './live-fetchers.mts';
import {
  classifyEvmTransactionReceipt,
  ERC20_TRANSFER_TOPIC,
  type EvmReceiptLog,
  type EvmTransactionReceipt,
  type SupportedPoolConfig,
} from './wallet-activity.mts';

export const DEFAULT_ETHEREUM_MAINNET_RPC_URL = 'https://ethereum-rpc.publicnode.com';
export const DEFAULT_ETHERSCAN_TX_BASE_URL = 'https://etherscan.io/tx';

export const DEFAULT_ETHEREUM_MAINNET_POOLS: readonly SupportedPoolConfig[] = [
  {
    network: 'ethereum-mainnet',
    poolAddress: '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640',
    protocol: 'Uniswap v3 USDC/WETH 0.05%',
    tokenA: {
      symbol: 'USDC',
      network: 'ethereum-mainnet',
      address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
      decimals: 6,
    },
    tokenB: {
      symbol: 'ETH',
      network: 'ethereum-mainnet',
      address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
      decimals: 18,
    },
    quoteSymbols: ['USDC', 'USDT', 'ETH', 'WETH'],
  },
];

export const DEFAULT_ETHEREUM_KNOWN_ASSETS: readonly (EventAssetRef & { address: string })[] = [
  {
    symbol: 'WETH',
    network: 'ethereum-mainnet',
    address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    decimals: 18,
  },
  {
    symbol: 'USDC',
    network: 'ethereum-mainnet',
    address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    decimals: 6,
  },
  {
    symbol: 'USDT',
    network: 'ethereum-mainnet',
    address: '0xdac17f958d2ee523a2206206994597c13d831ec7',
    decimals: 6,
  },
];

export interface EthereumWalletClient {
  getFinalizedBlockNumber(): Promise<bigint>;
  fetchCandidateTxHashes(
    walletAddress: string,
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<readonly string[]>;
  fetchFinalizedTransactionReceipt(txHash: string): Promise<EvmTransactionReceipt | null>;
}

const TX_HASH_REGEX = /^0x[0-9a-fA-F]{64}$/;

function padTopicAddress(address: string): string {
  const clean = normalizeChainAddress(readWalletOrTokenAddress(address, 'address'));
  if (!/^0x[0-9a-f]{40}$/.test(clean)) {
    throw new TypeError(`Expected EVM address, got "${address}"`);
  }
  return `0x${clean.slice(2).padStart(64, '0')}`;
}

function toHexQuantity(blockNumber: bigint): string {
  return `0x${blockNumber.toString(16)}`;
}

export function createEthereumMainnetClient(options: {
  rpcUrl?: string;
  trackedTokenAddresses?: readonly string[];
  fetchImpl?: typeof fetch;
} = {}): EthereumWalletClient {
  const rpcUrl = readHttpUrl(options.rpcUrl ?? DEFAULT_ETHEREUM_MAINNET_RPC_URL, 'options.rpcUrl');
  const trackedTokenAddresses = (
    options.trackedTokenAddresses ?? DEFAULT_ETHEREUM_KNOWN_ASSETS.map((asset) => asset.address)
  ).map((addr) => normalizeChainAddress(readWalletOrTokenAddress(addr, 'trackedTokenAddresses')));
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let nextRpcId = 1;

  async function rpcCall<T>(method: string, params: readonly unknown[]): Promise<T> {
    const id = nextRpcId;
    nextRpcId += 1;
    const response = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
    });
    if (!response.ok) {
      throw new Error(`Ethereum RPC HTTP ${String(response.status)} on ${method}`);
    }
    const payload = (await response.json()) as {
      result?: T;
      error?: { code?: number; message?: string };
    };
    if (payload.error !== undefined) {
      throw new Error(
        `Ethereum RPC ${method} error: ${payload.error.message ?? String(payload.error.code ?? 'unknown')}`,
      );
    }
    return payload.result as T;
  }

  async function getFinalizedBlockNumber(): Promise<bigint> {
    const block = await rpcCall<{ number?: string } | null>('eth_getBlockByNumber', ['finalized', false]);
    if (block === null || typeof block.number !== 'string') {
      throw new Error('Ethereum RPC returned missing finalized block number');
    }
    return BigInt(block.number);
  }

  return {
    getFinalizedBlockNumber,

    async fetchCandidateTxHashes(
      walletAddress: string,
      fromBlock: bigint,
      toBlock: bigint,
    ): Promise<readonly string[]> {
      if (toBlock < fromBlock) {
        return [];
      }
      const topicAddress = padTopicAddress(walletAddress);
      const fromHex = toHexQuantity(fromBlock);
      const toHex = toHexQuantity(toBlock);

      interface RawRpcLog {
        transactionHash?: string;
        blockNumber?: string;
        logIndex?: string;
      }

      const [outgoingLogs, incomingLogs] = await Promise.all([
        rpcCall<RawRpcLog[]>('eth_getLogs', [
          {
            ...(trackedTokenAddresses.length > 0 ? { address: trackedTokenAddresses } : {}),
            fromBlock: fromHex,
            toBlock: toHex,
            topics: [ERC20_TRANSFER_TOPIC, topicAddress],
          },
        ]),
        rpcCall<RawRpcLog[]>('eth_getLogs', [
          {
            ...(trackedTokenAddresses.length > 0 ? { address: trackedTokenAddresses } : {}),
            fromBlock: fromHex,
            toBlock: toHex,
            topics: [ERC20_TRANSFER_TOPIC, null, topicAddress],
          },
        ]),
      ]);

      const combined = [...outgoingLogs, ...incomingLogs].filter(
        (entry): entry is Required<Pick<RawRpcLog, 'transactionHash'>> & RawRpcLog =>
          typeof entry.transactionHash === 'string' && TX_HASH_REGEX.test(entry.transactionHash),
      );
      combined.sort((a, b) => {
        const blockDiff = BigInt(a.blockNumber ?? '0x0') - BigInt(b.blockNumber ?? '0x0');
        if (blockDiff !== 0n) {
          return blockDiff < 0n ? -1 : 1;
        }
        const logDiff = Number(BigInt(a.logIndex ?? '0x0')) - Number(BigInt(b.logIndex ?? '0x0'));
        return logDiff;
      });

      const seen = new Set<string>();
      const txHashes: string[] = [];
      for (const entry of combined) {
        const normalized = entry.transactionHash.toLowerCase();
        if (!seen.has(normalized)) {
          seen.add(normalized);
          txHashes.push(normalized);
        }
      }
      return txHashes;
    },

    async fetchFinalizedTransactionReceipt(txHash: string): Promise<EvmTransactionReceipt | null> {
      const normalizedHash = txHash.trim().toLowerCase();
      if (!TX_HASH_REGEX.test(normalizedHash)) {
        throw new TypeError(`Invalid Ethereum transaction hash "${txHash}"`);
      }

      interface RawReceipt {
        transactionHash?: string;
        blockNumber?: string | null;
        status?: '0x1' | '0x0' | number;
        from?: string;
        to?: string | null;
        logs?: {
          logIndex?: string | number;
          address?: string;
          topics?: string[];
          data?: string;
        }[];
      }

      const receipt = await rpcCall<RawReceipt | null>('eth_getTransactionReceipt', [normalizedHash]);
      if (receipt === null || receipt.blockNumber === null || receipt.blockNumber === undefined) {
        return null;
      }

      const finalizedBlock = await getFinalizedBlockNumber();
      const receiptBlock = BigInt(receipt.blockNumber);
      if (receiptBlock > finalizedBlock) {
        return {
          transactionHash: normalizedHash,
          status: receipt.status ?? '0x1',
          finalized: false,
          blockTimestamp: new Date(0).toISOString(),
          logs: [],
        };
      }

      const [block, tx] = await Promise.all([
        rpcCall<{ timestamp?: string } | null>('eth_getBlockByNumber', [receipt.blockNumber, false]),
        rpcCall<{ from?: string; to?: string | null; value?: string } | null>(
          'eth_getTransactionByHash',
          [normalizedHash],
        ),
      ]);

      const timestampSeconds = block?.timestamp !== undefined ? Number(BigInt(block.timestamp)) : 0;
      const blockTimestamp = new Date(timestampSeconds * 1000).toISOString();
      const logs: EvmReceiptLog[] = (receipt.logs ?? []).map((log, index) => ({
        logIndex:
          typeof log.logIndex === 'number'
            ? log.logIndex
            : typeof log.logIndex === 'string'
              ? Number(BigInt(log.logIndex))
              : index,
        address: log.address ?? '0x0000000000000000000000000000000000000000',
        topics: Array.isArray(log.topics) ? log.topics : [],
        data: log.data ?? '0x',
      }));

      const valueWei = tx?.value !== undefined ? BigInt(tx.value).toString() : undefined;
      const fromAddr = tx?.from ?? receipt.from;
      const toAddr = tx?.to ?? receipt.to;

      return {
        transactionHash: (receipt.transactionHash ?? normalizedHash).toLowerCase(),
        status: receipt.status ?? '0x1',
        finalized: true,
        blockTimestamp,
        logs,
        ...(fromAddr === undefined ? {} : { from: fromAddr }),
        ...(toAddr === undefined ? {} : { to: toAddr }),
        ...(valueWei === undefined ? {} : { valueWei }),
      };
    },
  };
}

export async function pollEthereumWalletSource(options: {
  source: WalletSource;
  store: DurableIngestionStore;
  ethereumClient: EthereumWalletClient;
  supportedPools?: readonly SupportedPoolConfig[];
  knownAssets?: readonly (EventAssetRef & { address: string })[];
  knownExchangeAddresses?: Readonly<Record<string, string>>;
  explorerTxBaseUrl?: string;
  initialLookbackBlocks?: bigint;
  maxBlockSpan?: bigint;
  maxTransactionsPerCycle?: number;
  observedAt?: string;
}): Promise<SourcePollOutcome> {
  const nowIso =
    options.observedAt === undefined
      ? new Date().toISOString()
      : readIsoUtcTimestamp(options.observedAt, 'options.observedAt');

  try {
    const previousCursor = await options.store.getCursor(options.source.id);
    const finalizedBlock = await options.ethereumClient.getFinalizedBlockNumber();
    const initialLookback = options.initialLookbackBlocks ?? 50n;
    const maxBlockSpan = options.maxBlockSpan ?? 500n;
    const maxTx = options.maxTransactionsPerCycle ?? 10;

    const fromBlock =
      previousCursor !== null && /^\d+$/.test(previousCursor)
        ? BigInt(previousCursor) + 1n
        : finalizedBlock > initialLookback
          ? finalizedBlock - initialLookback
          : 0n;

    if (fromBlock > finalizedBlock) {
      const persisted = await options.store.persistEventsWithCursor({
        sourceId: options.source.id,
        cursor: previousCursor,
        events: [],
        completedAt: nowIso,
      });
      return { sourceId: options.source.id, ok: true, persisted };
    }

    const toBlock =
      fromBlock + maxBlockSpan - 1n < finalizedBlock
        ? fromBlock + maxBlockSpan - 1n
        : finalizedBlock;

    const txHashes = await options.ethereumClient.fetchCandidateTxHashes(
      options.source.address,
      fromBlock,
      toBlock,
    );
    const boundedHashes = maxTx > 0 && txHashes.length > maxTx ? txHashes.slice(-maxTx) : txHashes;

    const events: KantoraEvent[] = [];
    for (const txHash of boundedHashes) {
      const receipt = await options.ethereumClient.fetchFinalizedTransactionReceipt(txHash);
      if (receipt === null) {
        continue;
      }
      const classified = classifyEvmTransactionReceipt(receipt, {
        sourceId: options.source.id,
        dataSource: options.source.dataSource,
        network: options.source.network,
        observedWalletAddress: options.source.address,
        supportedPools: options.supportedPools ?? DEFAULT_ETHEREUM_MAINNET_POOLS,
        knownAssets: options.knownAssets ?? DEFAULT_ETHEREUM_KNOWN_ASSETS,
        explorerTxBaseUrl: options.explorerTxBaseUrl ?? DEFAULT_ETHERSCAN_TX_BASE_URL,
        observedAt: nowIso,
        ...(options.knownExchangeAddresses === undefined
          ? {}
          : { knownExchangeAddresses: options.knownExchangeAddresses }),
      });
      if (classified !== null) {
        events.push(classified);
      }
    }

    const persisted = await options.store.persistEventsWithCursor({
      sourceId: options.source.id,
      cursor: toBlock.toString(),
      events,
      completedAt: nowIso,
    });
    return { sourceId: options.source.id, ok: true, persisted };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Ethereum wallet polling failed';
    await options.store.recordSourceFailure({
      sourceId: options.source.id,
      failedAt: nowIso,
      errorMessage,
    });
    return { sourceId: options.source.id, ok: false, errorMessage };
  }
}

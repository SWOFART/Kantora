import {
  normalizeChainAddress,
  readDataSource,
  readIsoUtcTimestamp,
  readNetworkId,
  readNonEmptyString,
  readWalletOrTokenAddress,
  type RecordDataSource,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  buildOnchainDeduplicationKey,
  parseKantoraEvent,
  type ConfirmedWalletSwapEvent,
  type EventAssetRef,
  type UnsupportedClaimEvent,
  type WalletTransferEvent,
} from '../../../../packages/contracts/src/events.mts';

export const UNISWAP_V2_SWAP_TOPIC =
  '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
export const UNISWAP_V3_SWAP_TOPIC =
  '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
export const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const SUPPORTED_SWAP_TOPICS = new Set([UNISWAP_V2_SWAP_TOPIC, UNISWAP_V3_SWAP_TOPIC]);
const DEFAULT_QUOTE_SYMBOLS = new Set(['HBAR', 'WHBAR', 'USDC', 'USDT', 'ETH', 'WETH']);

export interface SupportedPoolConfig {
  network: string;
  poolAddress: string;
  protocol: string;
  tokenA: EventAssetRef & { address: string };
  tokenB: EventAssetRef & { address: string };
  quoteSymbols?: readonly string[];
}

export interface HederaMirrorTokenTransfer {
  token_id: string;
  account: string;
  amount: number | string;
}

export interface HederaMirrorAccountTransfer {
  account: string;
  amount: number | string;
}

export interface HederaMirrorTransaction {
  transaction_id: string;
  nonce?: number;
  scheduled?: boolean;
  consensus_timestamp: string;
  parent_consensus_timestamp?: string | null;
  result: string;
  charged_tx_fee?: number | string;
  token_transfers?: readonly HederaMirrorTokenTransfer[];
  transfers?: readonly HederaMirrorAccountTransfer[];
}

export interface HederaWalletClassifyOptions {
  sourceId: string;
  dataSource: RecordDataSource;
  network?: string;
  observedWalletAddress: string;
  supportedPools: readonly SupportedPoolConfig[];
  observedAt: string;
  hashScanNetworkSegment?: 'testnet' | 'mainnet';
}

export interface EvmReceiptLog {
  logIndex: number;
  address: string;
  topics: readonly string[];
  data: string;
}

export interface EvmTransactionReceipt {
  transactionHash: string;
  status: '0x1' | '0x0' | 1 | 0;
  finalized: boolean;
  blockTimestamp: string;
  logs: readonly EvmReceiptLog[];
  from?: string;
  to?: string | null;
  valueWei?: string;
}

export interface EvmWalletClassifyOptions {
  sourceId: string;
  dataSource: RecordDataSource;
  network: string;
  observedWalletAddress: string;
  supportedPools: readonly SupportedPoolConfig[];
  knownAssets: readonly (EventAssetRef & { address: string })[];
  explorerTxBaseUrl: string;
  observedAt: string;
  knownExchangeAddresses?: Readonly<Record<string, string>>;
}

export type WalletActivityEvent =
  | ConfirmedWalletSwapEvent
  | WalletTransferEvent
  | UnsupportedClaimEvent;

function parseHederaConsensusTimestamp(ts: string): string {
  const match = /^(\d+)\.(\d{1,9})$/.exec(ts);
  if (match === null) {
    throw new TypeError(`Invalid Hedera consensus_timestamp "${ts}"`);
  }
  const seconds = Number(match[1]);
  const millis = Math.floor(Number(match[2].padEnd(9, '0')) / 1_000_000);
  return new Date(seconds * 1000 + millis).toISOString();
}

function toHashScanTxUrl(txId: string, networkSegment: 'testnet' | 'mainnet'): string {
  const normalized = txId.replace('@', '-').replace(/\.(?=\d+$)/, '-');
  return `https://hashscan.io/${networkSegment}/transaction/${encodeURIComponent(normalized)}`;
}

function determineSwapDirection(
  spentAsset: EventAssetRef,
  acquiredAsset: EventAssetRef,
  quoteSymbols: ReadonlySet<string>,
): { direction: 'BUY' | 'SELL'; primaryAsset: EventAssetRef } {
  const spentIsQuote = quoteSymbols.has(spentAsset.symbol.toUpperCase());
  const acquiredIsQuote = quoteSymbols.has(acquiredAsset.symbol.toUpperCase());

  if (spentIsQuote && !acquiredIsQuote) {
    return { direction: 'BUY', primaryAsset: acquiredAsset };
  }
  if (!spentIsQuote && acquiredIsQuote) {
    return { direction: 'SELL', primaryAsset: spentAsset };
  }
  return { direction: 'BUY', primaryAsset: acquiredAsset };
}

function poolAssetLookup(
  pool: SupportedPoolConfig,
  assetAddress: string,
): (EventAssetRef & { address: string }) | undefined {
  const normalized = normalizeChainAddress(assetAddress);
  if (normalizeChainAddress(pool.tokenA.address) === normalized) {
    return pool.tokenA;
  }
  if (normalizeChainAddress(pool.tokenB.address) === normalized) {
    return pool.tokenB;
  }
  return undefined;
}

export function classifyHederaMirrorTransaction(
  tx: HederaMirrorTransaction,
  options: HederaWalletClassifyOptions,
): WalletActivityEvent | null {
  // Only finalized, successful Hedera consensus transactions are eligible.
  if (tx.result !== 'SUCCESS') {
    return null;
  }

  const network = readNetworkId(options.network ?? 'hedera-testnet', 'options.network');
  const sourceId = readNonEmptyString(options.sourceId, 'options.sourceId');
  const dataSource = readDataSource(options.dataSource, 'options.dataSource');
  const observedWallet = normalizeChainAddress(
    readWalletOrTokenAddress(options.observedWalletAddress, 'options.observedWalletAddress'),
  );
  const observedAt = readIsoUtcTimestamp(options.observedAt, 'options.observedAt');
  const publishedAt = parseHederaConsensusTimestamp(tx.consensus_timestamp);
  const txUrl = toHashScanTxUrl(tx.transaction_id, options.hashScanNetworkSegment ?? 'testnet');

  const tokenTransfers = tx.token_transfers ?? [];
  const walletTokenDeltas = new Map<string, bigint>();
  const counterpartyAccounts = new Set<string>();

  for (const transfer of tokenTransfers) {
    const account = normalizeChainAddress(transfer.account);
    const amount = BigInt(transfer.amount);
    if (account === observedWallet) {
      walletTokenDeltas.set(transfer.token_id, (walletTokenDeltas.get(transfer.token_id) ?? 0n) + amount);
    } else if (amount !== 0n) {
      counterpartyAccounts.add(account);
    }
  }

  const matchedPool = options.supportedPools.find(
    (pool) =>
      pool.network === network &&
      counterpartyAccounts.has(normalizeChainAddress(pool.poolAddress)),
  );

  const nonZeroFlows = Array.from(walletTokenDeltas.entries()).filter(([, delta]) => delta !== 0n);

  if (matchedPool !== undefined) {
    const outflows = nonZeroFlows.filter(([, delta]) => delta < 0n);
    const inflows = nonZeroFlows.filter(([, delta]) => delta > 0n);

    if (outflows.length === 1 && inflows.length === 1) {
      const [[spentTokenId, spentDelta]] = outflows;
      const [[acquiredTokenId, acquiredDelta]] = inflows;
      const spentAsset = poolAssetLookup(matchedPool, spentTokenId);
      const acquiredAsset = poolAssetLookup(matchedPool, acquiredTokenId);

      if (spentAsset !== undefined && acquiredAsset !== undefined) {
        const quoteSymbols = new Set(
          (matchedPool.quoteSymbols ?? Array.from(DEFAULT_QUOTE_SYMBOLS)).map((s) =>
            s.toUpperCase(),
          ),
        );
        const { direction, primaryAsset } = determineSwapDirection(
          spentAsset,
          acquiredAsset,
          quoteSymbols,
        );

        return parseKantoraEvent({
          id: `evt:hedera:${dataSource}:${tx.transaction_id}:0`,
          dataSource,
          sourceId,
          deduplicationKey: buildOnchainDeduplicationKey(network, tx.transaction_id, 0),
          kind: 'wallet_swap',
          validationOutcome: 'confirmed_wallet_swap',
          asset: primaryAsset,
          publishedAt,
          observedAt,
          summary: `Observed wallet executed a confirmed ${matchedPool.protocol} ${direction} of ${primaryAsset.symbol}.`,
          evidence: {
            kind: 'onchain_swap',
            url: txUrl,
            network,
            txId: tx.transaction_id,
            logIndex: 0,
            walletAddress: observedWallet,
            poolAddress: matchedPool.poolAddress,
            protocol: matchedPool.protocol,
            finality: 'confirmed',
            direction,
            spentAsset,
            spentAmountBaseUnits: (-spentDelta).toString(),
            acquiredAsset,
            acquiredAmountBaseUnits: acquiredDelta.toString(),
          },
        }) as ConfirmedWalletSwapEvent;
      }
    }

    // Pool interaction without an unambiguous 1-in/1-out swap (e.g. LP deposit) stays in Research.
    return parseKantoraEvent({
      id: `evt:hedera:${dataSource}:${tx.transaction_id}:0`,
      dataSource,
      sourceId,
      deduplicationKey: buildOnchainDeduplicationKey(network, tx.transaction_id, 0),
      kind: 'unsupported_claim',
      validationOutcome: 'unsupported_claim',
      asset: matchedPool.tokenA,
      publishedAt,
      observedAt,
      summary: 'Ambiguous DEX pool interaction cannot be classified as a directional wallet swap.',
      evidence: {
        kind: 'unverified_claim',
        url: txUrl,
        permalink: txUrl,
        provider: 'onchain_monitor',
        providerEventId: tx.transaction_id,
        reason: 'Pool interaction did not produce a single spent asset and single acquired asset for the observed wallet.',
      },
    }) as UnsupportedClaimEvent;
  }

  // Ordinary token transfer (no supported DEX pool): must stay classified as ordinary_transfer.
  if (nonZeroFlows.length === 1) {
    const [[tokenId, delta]] = nonZeroFlows;
    const counterparty =
      tokenTransfers.find(
        (entry) =>
          entry.token_id === tokenId &&
          normalizeChainAddress(entry.account) !== observedWallet &&
          (delta > 0n ? BigInt(entry.amount) < 0n : BigInt(entry.amount) > 0n),
      )?.account ?? observedWallet;

    const fromAddress = delta > 0n ? counterparty : observedWallet;
    const toAddress = delta > 0n ? observedWallet : counterparty;
    const amountBaseUnits = (delta > 0n ? delta : -delta).toString();

    return parseKantoraEvent({
      id: `evt:hedera:${dataSource}:${tx.transaction_id}:0`,
      dataSource,
      sourceId,
      deduplicationKey: buildOnchainDeduplicationKey(network, tx.transaction_id, 0),
      kind: 'wallet_transfer',
      validationOutcome: 'ordinary_transfer',
      asset: {
        symbol: tokenId,
        network,
        address: tokenId,
      },
      publishedAt,
      observedAt,
      summary: 'Confirmed ordinary token transfer without a supported DEX pool swap.',
      evidence: {
        kind: 'onchain_transfer',
        url: txUrl,
        network,
        txId: tx.transaction_id,
        logIndex: 0,
        fromAddress,
        toAddress,
        observedWalletAddress: observedWallet,
        asset: {
          symbol: tokenId,
          network,
          address: tokenId,
        },
        amountBaseUnits,
        finality: 'confirmed',
      },
    }) as WalletTransferEvent;
  }

  return null;
}

function decodeTopicAddress(topic: string | undefined): string | null {
  if (topic === undefined || !/^0x[0-9a-fA-F]{64}$/.test(topic)) {
    return null;
  }
  const address = `0x${topic.slice(26).toLowerCase()}`;
  return /^0x0{40}$/.test(address) ? null : address;
}

function decodeUint256Data(data: string): bigint | null {
  if (!/^0x[0-9a-fA-F]{64}$/.test(data)) {
    return null;
  }
  return BigInt(data);
}

export function classifyEvmTransactionReceipt(
  receipt: EvmTransactionReceipt,
  options: EvmWalletClassifyOptions,
): WalletActivityEvent | null {
  if (!receipt.finalized || (receipt.status !== '0x1' && receipt.status !== 1)) {
    return null;
  }

  const network = readNetworkId(options.network, 'options.network');
  const sourceId = readNonEmptyString(options.sourceId, 'options.sourceId');
  const dataSource = readDataSource(options.dataSource, 'options.dataSource');
  const observedWallet = normalizeChainAddress(
    readWalletOrTokenAddress(options.observedWalletAddress, 'options.observedWalletAddress'),
  );
  const publishedAt = readIsoUtcTimestamp(receipt.blockTimestamp, 'receipt.blockTimestamp');
  const observedAt = readIsoUtcTimestamp(options.observedAt, 'options.observedAt');
  const txUrl = `${options.explorerTxBaseUrl.replace(/\/+$/, '')}/${receipt.transactionHash}`;

  const poolByAddress = new Map<string, SupportedPoolConfig>();
  for (const pool of options.supportedPools) {
    if (pool.network === network) {
      poolByAddress.set(normalizeChainAddress(pool.poolAddress), pool);
    }
  }

  const assetByAddress = new Map<string, EventAssetRef & { address: string }>();
  for (const asset of options.knownAssets) {
    assetByAddress.set(normalizeChainAddress(asset.address), asset);
  }

  let matchedSwapLog: { log: EvmReceiptLog; pool: SupportedPoolConfig } | undefined;
  const walletDeltas = new Map<string, bigint>();
  const walletTransferLogs: {
    logIndex: number;
    tokenAddress: string;
    from: string;
    to: string;
    amount: bigint;
  }[] = [];

  for (const log of receipt.logs) {
    const topic0 = log.topics.at(0)?.toLowerCase();
    const logAddress = normalizeChainAddress(log.address);

    if (topic0 !== undefined && SUPPORTED_SWAP_TOPICS.has(topic0)) {
      const pool = poolByAddress.get(logAddress);
      if (pool !== undefined && matchedSwapLog === undefined) {
        matchedSwapLog = { log, pool };
      }
    }

    if (topic0 === ERC20_TRANSFER_TOPIC) {
      const from = decodeTopicAddress(log.topics.at(1));
      const to = decodeTopicAddress(log.topics.at(2));
      const amount = decodeUint256Data(log.data);
      if (from === null || to === null || amount === null || amount === 0n) {
        continue;
      }
      if (from === observedWallet) {
        walletDeltas.set(logAddress, (walletDeltas.get(logAddress) ?? 0n) - amount);
        walletTransferLogs.push({ logIndex: log.logIndex, tokenAddress: logAddress, from, to, amount });
      } else if (to === observedWallet) {
        walletDeltas.set(logAddress, (walletDeltas.get(logAddress) ?? 0n) + amount);
        walletTransferLogs.push({ logIndex: log.logIndex, tokenAddress: logAddress, from, to, amount });
      }
    }
  }

  const nonZeroFlows = Array.from(walletDeltas.entries()).filter(([, delta]) => delta !== 0n);

  if (matchedSwapLog !== undefined) {
    const { log, pool } = matchedSwapLog;
    const outflows = nonZeroFlows.filter(([, delta]) => delta < 0n);
    const inflows = nonZeroFlows.filter(([, delta]) => delta > 0n);

    if (outflows.length === 1 && inflows.length === 1) {
      const [[spentAddr, spentDelta]] = outflows;
      const [[acquiredAddr, acquiredDelta]] = inflows;
      const spentAsset = poolAssetLookup(pool, spentAddr) ?? assetByAddress.get(spentAddr);
      const acquiredAsset = poolAssetLookup(pool, acquiredAddr) ?? assetByAddress.get(acquiredAddr);

      if (spentAsset !== undefined && acquiredAsset !== undefined) {
        const quoteSymbols = new Set(
          (pool.quoteSymbols ?? Array.from(DEFAULT_QUOTE_SYMBOLS)).map((s) => s.toUpperCase()),
        );
        const { direction, primaryAsset } = determineSwapDirection(
          spentAsset,
          acquiredAsset,
          quoteSymbols,
        );

        return parseKantoraEvent({
          id: `evt:evm:${dataSource}:${receipt.transactionHash.toLowerCase()}:${String(log.logIndex)}`,
          dataSource,
          sourceId,
          deduplicationKey: buildOnchainDeduplicationKey(
            network,
            receipt.transactionHash,
            log.logIndex,
          ),
          kind: 'wallet_swap',
          validationOutcome: 'confirmed_wallet_swap',
          asset: primaryAsset,
          publishedAt,
          observedAt,
          summary: `Observed wallet executed a confirmed ${pool.protocol} ${direction} of ${primaryAsset.symbol}.`,
          evidence: {
            kind: 'onchain_swap',
            url: txUrl,
            network,
            txId: receipt.transactionHash,
            logIndex: log.logIndex,
            walletAddress: observedWallet,
            poolAddress: pool.poolAddress,
            protocol: pool.protocol,
            finality: 'confirmed',
            direction,
            spentAsset,
            spentAmountBaseUnits: (-spentDelta).toString(),
            acquiredAsset,
            acquiredAmountBaseUnits: acquiredDelta.toString(),
          },
        }) as ConfirmedWalletSwapEvent;
      }
    }

    return parseKantoraEvent({
      id: `evt:evm:${dataSource}:${receipt.transactionHash.toLowerCase()}:${String(log.logIndex)}`,
      dataSource,
      sourceId,
      deduplicationKey: buildOnchainDeduplicationKey(
        network,
        receipt.transactionHash,
        log.logIndex,
      ),
      kind: 'unsupported_claim',
      validationOutcome: 'unsupported_claim',
      asset: pool.tokenA,
      publishedAt,
      observedAt,
      summary: 'Ambiguous EVM swap log could not be matched to observed wallet flows.',
      evidence: {
        kind: 'unverified_claim',
        url: txUrl,
        permalink: txUrl,
        provider: 'onchain_monitor',
        providerEventId: `${receipt.transactionHash}:${String(log.logIndex)}`,
        reason: 'Observed wallet net asset flows did not confirm a single-direction swap.',
      },
    }) as UnsupportedClaimEvent;
  }

  const firstTransfer = walletTransferLogs.at(0);
  if (firstTransfer !== undefined && nonZeroFlows.length === 1) {
    const knownAsset = assetByAddress.get(firstTransfer.tokenAddress) ?? {
      symbol: firstTransfer.tokenAddress,
      network,
      address: firstTransfer.tokenAddress,
    };
    const exchangeLabel = options.knownExchangeAddresses?.[firstTransfer.to.toLowerCase()];
    const transferSummary =
      exchangeLabel === undefined
        ? 'Confirmed ordinary ERC-20 transfer without a supported DEX swap log.'
        : `Confirmed ERC-20 exchange deposit (${exchangeLabel}) without a supported DEX swap log.`;

    return parseKantoraEvent({
      id: `evt:evm:${dataSource}:${receipt.transactionHash.toLowerCase()}:${String(firstTransfer.logIndex)}`,
      dataSource,
      sourceId,
      deduplicationKey: buildOnchainDeduplicationKey(
        network,
        receipt.transactionHash,
        firstTransfer.logIndex,
      ),
      kind: 'wallet_transfer',
      validationOutcome: 'ordinary_transfer',
      asset: knownAsset,
      publishedAt,
      observedAt,
      summary: transferSummary,
      evidence: {
        kind: 'onchain_transfer',
        url: txUrl,
        network,
        txId: receipt.transactionHash,
        logIndex: firstTransfer.logIndex,
        fromAddress: firstTransfer.from,
        toAddress: firstTransfer.to,
        observedWalletAddress: observedWallet,
        asset: knownAsset,
        amountBaseUnits: firstTransfer.amount.toString(),
        finality: 'confirmed',
      },
    }) as WalletTransferEvent;
  }

  if (
    nonZeroFlows.length === 0 &&
    typeof receipt.from === 'string' &&
    typeof receipt.to === 'string' &&
    receipt.to.length > 0 &&
    receipt.valueWei !== undefined
  ) {
    const value = BigInt(receipt.valueWei);
    if (value > 0n) {
      const fromAddr = normalizeChainAddress(readWalletOrTokenAddress(receipt.from, 'receipt.from'));
      const toAddr = normalizeChainAddress(readWalletOrTokenAddress(receipt.to, 'receipt.to'));
      if (fromAddr === observedWallet || toAddr === observedWallet) {
        const exchangeLabel = options.knownExchangeAddresses?.[toAddr.toLowerCase()];
        const nativeSummary =
          exchangeLabel === undefined
            ? 'Confirmed native ETH transfer without a supported DEX swap log.'
            : `Confirmed native ETH exchange deposit (${exchangeLabel}) without a supported DEX swap log.`;
        const ethAsset: EventAssetRef = {
          symbol: 'ETH',
          network,
          decimals: 18,
        };
        return parseKantoraEvent({
          id: `evt:evm:${dataSource}:${receipt.transactionHash.toLowerCase()}:0`,
          dataSource,
          sourceId,
          deduplicationKey: buildOnchainDeduplicationKey(network, receipt.transactionHash, 0),
          kind: 'wallet_transfer',
          validationOutcome: 'ordinary_transfer',
          asset: ethAsset,
          publishedAt,
          observedAt,
          summary: nativeSummary,
          evidence: {
            kind: 'onchain_transfer',
            url: txUrl,
            network,
            txId: receipt.transactionHash,
            logIndex: 0,
            fromAddress: fromAddr,
            toAddress: toAddr,
            observedWalletAddress: observedWallet,
            asset: ethAsset,
            amountBaseUnits: value.toString(),
            finality: 'confirmed',
          },
        }) as WalletTransferEvent;
      }
    }
  }

  return null;
}

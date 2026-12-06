import { Interface, ZeroAddress } from 'ethers';
import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import {
  readDecimalBaseUnits, readIsoUtcTimestamp, readNonEmptyString, readObject, readPositiveBaseUnits,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { createUniswapV4TraderGateway } from '../evm/uniswap-v4-gateway.mts';
import { createHederaTraderGateway } from '../hedera/trader-gateway.mts';
import type { DurableIngestionStore } from '../ingestion/event-store.mts';
import { createHederaMirrorClient } from '../ingestion/live-fetchers.mts';
import type { TransactionalSqlClient } from '../persistence/postgres-stores.mts';
import { PostgresTraderDecisionStore } from '../persistence/postgres-trader-store.mts';
import { PostgresTreasuryStore } from '../persistence/postgres-treasury-store.mts';
import type { ResearchKeyRing } from '../research/signer.mts';
import type { ResearchX402Service } from '../research/x402-service.mts';
import { DirectXStore, runDirectXCycle } from './direct-x.mts';
import { createLiveQuoteProvider, createUniswapV4LiveQuoteProvider } from './live-quotes.mts';
import type { TradingMarket } from './market-quotes.mts';
import { matchesMarketAsset } from './paid-research-checks.mts';
import { runPaidResearchTrade, type PaidTraderAdapters, type ResearchOrder } from './paid-research-trader.mts';
import type { parseEvmTradingRuntimeConfig, parseTradingRuntimeConfig } from './runtime-config.mts';
import { createEvmTestnetBenefitEstimator, createTestnetBenefitEstimator } from './testnet-benefit.mts';

type Settings = ReturnType<typeof parseTradingRuntimeConfig>;
type EvmSettings = ReturnType<typeof parseEvmTradingRuntimeConfig>;

export interface TraderCycleFilter {
  allowedEventIds?: ReadonlySet<string>;
}

export interface ManagedTradingRuntime {
  venue: 'saucerswap-v2' | 'uniswap-v4';
  market: TradingMarket;
  runCycle(filter?: TraderCycleFilter): Promise<{ attempted: number; completed: number; errors: number }>;
  close(): void;
}

const erc20BalanceAbi = new Interface(['function balanceOf(address owner) view returns (uint256)']);

async function json(url: string, fetchImpl: typeof fetch, init?: RequestInit): Promise<unknown> {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!response.ok) throw new Error(`Trading integration returned HTTP ${String(response.status)}`);
  return response.json() as Promise<unknown>;
}

function balance(value: unknown): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return BigInt(readDecimalBaseUnits(value, 'confirmed balance'));
}

function toConfirmedBalanceMap(assets: ReadonlyMap<string, { confirmedBalance: bigint }>): Map<string, bigint> {
  return new Map(Array.from(assets, ([asset, entry]) => [asset, entry.confirmedBalance]));
}

async function fundingBalances(settings: Settings, mirrorUrl: string, fetchImpl: typeof fetch) {
  const base = mirrorUrl.replace(/\/$/, '');
  const account = readObject(await json(`${base}/api/v1/accounts/${settings.payer}`, fetchImpl), 'Trader account');
  if (account.account !== settings.payer || account.deleted !== false
    || typeof account.evm_address !== 'string' || account.evm_address.toLowerCase() !== settings.payerEvmAddress.toLowerCase()) {
    throw new Error('Mirror Node Trader account does not match the deployment');
  }
  const available = readObject(account.balance, 'Trader balance');
  const balances = new Map([['HBAR', balance(available.balance)]]);
  if (!Array.isArray(available.tokens)) throw new TypeError('Mirror Node did not return token balances');
  for (const raw of available.tokens as unknown[]) {
    const token = readObject(raw, 'Trader token balance');
    const id = readNonEmptyString(token.token_id, 'Trader token ID');
    if (settings.limits.has(id)) balances.set(id, balance(token.balance));
  }
  for (const tokenId of settings.limits.keys()) {
    if (!balances.has(tokenId)) throw new Error('A funding asset has no verified Trader balance');
  }
  return new Map(Array.from(settings.limits, ([asset, limits]) => [asset, {
    ...limits, confirmedBalance: balances.get(asset) ?? 0n,
  }]));
}

async function evmRpcCall(url: string, fetchImpl: typeof fetch, method: string, params: readonly unknown[]): Promise<string> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new TypeError('EVM RPC endpoint must use HTTPS');
  const payload = readObject(await json(url, fetchImpl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), 'EVM RPC response');
  if (typeof payload.result !== 'string' || !/^0x[\da-fA-F]+$/.test(payload.result)) {
    throw new TypeError(`EVM RPC ${method} did not return a hex result`);
  }
  return payload.result;
}

async function evmFundingBalances(settings: EvmSettings, fetchImpl: typeof fetch) {
  const rpcUrl = settings.quotes.execution.rpcUrl;
  const payer = settings.payerEvmAddress;
  const assets = new Map<string, {
    feeReserve: bigint;
    perActionLimit: bigint;
    dailyLimit: bigint;
    confirmedBalance: bigint;
  }>();
  const ethHex = await evmRpcCall(rpcUrl, fetchImpl, 'eth_getBalance', [payer, 'latest']);
  const ethBalance = BigInt(ethHex);
  for (const [asset, limits] of settings.limits) {
    if (asset === 'ETH') {
      assets.set(asset, { ...limits, confirmedBalance: ethBalance });
    } else if (/^0x[\da-f]{40}$/i.test(asset) && asset.toLowerCase() !== ZeroAddress) {
      const data = erc20BalanceAbi.encodeFunctionData('balanceOf', [payer]);
      const raw = await evmRpcCall(rpcUrl, fetchImpl, 'eth_call', [{ to: asset, data }, 'latest']);
      const tokenBalance = erc20BalanceAbi.decodeFunctionResult('balanceOf', raw)[0] as bigint;
      assets.set(asset, { ...limits, confirmedBalance: tokenBalance });
    } else {
      throw new TypeError(`Unsupported EVM funding asset key: ${asset}`);
    }
  }
  return assets;
}

export async function createTradingRuntime(args: {
  settings: Settings;
  manifest: HederaDeploymentManifest;
  events: DurableIngestionStore;
  decisions: PostgresTraderDecisionStore;
  db: TransactionalSqlClient;
  traderPrivateKey: string;
  x402: ResearchX402Service;
  keyRing: ResearchKeyRing;
  benefitToken?: string;
  paused: () => boolean;
  now?: () => Date;
  fetchImpl?: typeof fetch;
}): Promise<ManagedTradingRuntime> {
  const { settings, manifest, decisions, events, paused, x402, keyRing } = args;
  const fetchImpl = args.fetchImpl ?? globalThis.fetch;
  const now = args.now ?? (() => new Date());
  const reward = settings.testnetReward;
  const estimateReward = reward && createTestnetBenefitEstimator({
    ...reward, maxReferenceShortfallBps: settings.trade.maxReferenceShortfallBps,
    fetchImpl, nowMs: () => now().getTime(),
  });
  const treasury = new PostgresTreasuryStore(args.db);
  const direct = new DirectXStore(args.db);
  const scope = { network: 'hedera-testnet', payer: settings.payer };
  const mirrorBase = manifest.mirrorNodeUrl.replace(/\/$/, '');
  const route = settings.quotes.market.saucerSwap;
  await Promise.all([[settings.inputTokenId, route.input.decimals], [settings.outputTokenId, route.output.decimals]].map(
    async ([tokenId, decimals]) => {
      const contract = readObject(await json(`${mirrorBase}/api/v1/tokens/${String(tokenId)}`, fetchImpl), 'trade token');
      if (contract.token_id !== tokenId || contract.deleted !== false || Number(contract.decimals) !== decimals) {
        throw new Error('Mirror Node token does not match the configured trade route');
      }
    },
  ));
  const quotes = createLiveQuoteProvider(settings.quotes, fetchImpl);
  const syncHederaBalances = async () => {
    try {
      const assets = await fundingBalances(settings, manifest.mirrorNodeUrl, fetchImpl);
      await treasury.syncConfirmedBalances(scope, toConfirmedBalanceMap(assets));
    } catch {
      // Keep existing confirmed balance on transient Mirror Node errors.
    }
  };
  if (await treasury.readPause(scope) === undefined) {
    await treasury.initializeFunding({
      ...scope, assets: await fundingBalances(settings, manifest.mirrorNodeUrl, fetchImpl),
      purchaseSlotLimits: new Map(),
    });
  } else {
    await syncHederaBalances();
  }
  const mirror = createHederaMirrorClient({
    baseUrl: manifest.mirrorNodeUrl,
    fetchImpl: (input, init) => fetchImpl(input, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'error' }),
  });
  const gateway = createHederaTraderGateway({
    config: {
      payer: settings.payer, payerEvmAddress: settings.payerEvmAddress, routerId: manifest.saucerSwap.routerId,
      routerAddress: settings.quotes.execution.router, rpcUrl: manifest.jsonRpcUrl,
      researchRecipient: settings.recipient, paymentAsset: settings.paymentAsset,
      paymentFeeBaseUnits: settings.paymentFeeBaseUnits,
      researchBudgetBaseUnits: settings.trade.research.remainingBudgetBaseUnits,
      swap: {
        poolAddress: route.poolId, inputAddress: route.input.address, outputAddress: route.output.address,
        inputTokenId: settings.inputTokenId, outputTokenId: settings.outputTokenId,
        feePips: settings.quotes.execution.feePips, maxFeeBaseUnits: settings.quotes.execution.expectedFeeBaseUnits,
        gas: settings.gas,
      },
    },
    privateKey: args.traderPrivateKey, treasury, mirror, paused, now, fetchImpl,
  });

  async function deliver(order: ResearchOrder, payment: Awaited<ReturnType<typeof gateway.pay>>) {
    if (payment.status !== 'SETTLED') return payment;
    const event = await events.getEventById(order.offer.eventId);
    if (event === undefined) return { status: 'UNKNOWN' } as const;
    const result = await x402.handlePurchaseRequest({ ...order, paymentProof: payment.proof }, {
      verifiedRecovery: { offer: order.offer, event },
    });
    return result.status === 200
      ? { status: 'PURCHASED', response: result.body } as const
      : { status: 'UNKNOWN' } as const;
  }

  const adapters: PaidTraderAdapters = {
    dataSource: 'live', events, decisions, quotes, now,
    research: {
      findOffer(event) {
        const offer = x402.getOffer(`offer:${event.id}`);
        return Promise.resolve(offer?.keyId === keyRing.getActiveVerificationKey().keyId ? offer : undefined);
      },
      purchase: async (order) => deliver(order, await gateway.pay(order)),
      async lookup(order) {
        const observed = await gateway.lookupPayment(order);
        if (observed.status !== 'UNKNOWN' || paused() || await gateway.paymentWasStaged(order)) {
          return deliver(order, observed);
        }
        return deliver(order, await gateway.pay(order));
      },
      resolveTrustedKey: keyRing.resolveVerificationKey,
    },
    swap: {
      async sizeLimits() {
        const capacity = await treasury.readCapacity(scope, settings.inputTokenId);
        return {
          mandateBaseUnits: String(capacity.perActionLimit), liquidityBaseUnits: settings.liquidityBaseUnits,
          spendableBaseUnits: String(capacity.balance),
        };
      },
      async estimate({ signal, quotes: snapshots, researchReceipt, minimumOutBaseUnits }) {
        const request = {
          eventId: signal.payload.eventId, outcome: signal.payload.outcome, snapshots, minimumOutBaseUnits,
          priceBaseUnits: researchReceipt.amountBaseUnits, paymentAsset: researchReceipt.asset,
          outputAsset: settings.outputTokenId,
        };
        try {
          if (estimateReward) return await estimateReward(request);
          if (settings.benefitUrl === undefined) return undefined;
          const response = readObject(await json(settings.benefitUrl, fetchImpl, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(args.benefitToken ? { authorization: `Bearer ${args.benefitToken}` } : {}),
            },
            body: JSON.stringify(request),
          }), 'benefit estimate');
          const validUntil = readIsoUtcTimestamp(response.validUntil, 'estimate expiry');
          if (response.eventId !== signal.payload.eventId || response.outputAsset !== settings.outputTokenId
            || response.minimumOutBaseUnits !== minimumOutBaseUnits || Date.parse(validUntil) <= now().getTime()) return undefined;
          return {
            grossBenefitBaseUnits: readDecimalBaseUnits(response.grossBenefitBaseUnits, 'gross benefit'),
            researchCostBaseUnits: readPositiveBaseUnits(response.researchCostBaseUnits, 'research cost'),
            executionCostBaseUnits: readPositiveBaseUnits(response.executionCostBaseUnits, 'execution cost'),
            evidence: readNonEmptyString(response.evidence, 'benefit evidence'),
            validUntil,
          };
        } catch {
          return undefined;
        }
      },
      allocateTransactionId: () => Promise.resolve(gateway.allocateTransactionId()),
      submit: (intent) => gateway.swap(intent),
      async lookup(intent) {
        const observed = await gateway.lookupSwap(intent);
        if (observed.status !== 'UNKNOWN' || paused() || await gateway.swapWasStaged(intent)) return observed;
        return gateway.swap(intent);
      },
    },
  };
  return {
    venue: 'saucerswap-v2',
    market: settings.quotes.market,
    close: gateway.close,
    async runCycle(filter?: TraderCycleFilter) {
      if (!paused()) {
        await syncHederaBalances();
      }
      const allowed = filter?.allowedEventIds;
      const recoverable = await decisions.listRunnableEvents('recover');
      const queuedBase = reward ? recoverable.filter((eventId) => eventId === reward.eventId) : recoverable;
      const queued = allowed ? queuedBase.filter((eventId) => allowed.has(eventId)) : queuedBase;
      const candidates = paused() ? [] : await decisions.listRunnableEvents('evaluate');
      const readyBase = reward ? candidates.filter((eventId) => eventId === reward.eventId) : candidates;
      const ready = allowed ? readyBase.filter((eventId) => allowed.has(eventId)) : readyBase;
      let completed = 0;
      let errors = 0;
      for (const eventId of [...queued, ...ready]) {
        try {
          const event = await events.getEventById(eventId);
          const topic = event?.kind === 'wallet_swap' ? 'confirmed-wallet-swap' : 'official-announcement';
          const result = await runPaidResearchTrade({
            ...settings.trade, eventId, research: { ...settings.trade.research, topic },
          }, adapters);
          if (result?.phase === 'COMPLETE') completed += 1;
        } catch {
          errors += 1;
        }
      }
      await runDirectXCycle({
        ...settings.trade, store: direct, quotes, market: settings.quotes.market,
        amountInBaseUnits: settings.trade.requestedAmountBaseUnits,
        inputTokenId: settings.inputTokenId, outputTokenId: settings.outputTokenId,
        allocate: gateway.allocateTransactionId, paused: () => reward !== undefined || paused(), now,
        capacity: async () => {
          const { balance: available, perActionLimit } = await treasury.readCapacity(scope, settings.inputTokenId);
          const liquidity = BigInt(settings.liquidityBaseUnits);
          return [available, perActionLimit, liquidity].reduce((min, value) => value < min ? value : min);
        },
        submit: (intent, recheck) => gateway.swap(intent, undefined, recheck),
        async lookup(intent, recheck) {
          const observed = await gateway.lookupSwap(intent);
          if (observed.status !== 'UNKNOWN' || paused() || await gateway.swapWasStaged(intent)) return observed;
          return gateway.swap(intent, undefined, recheck);
        },
      });
      return { attempted: queued.length + ready.length, completed, errors };
    },
  };
}

export async function createEvmTradingRuntime(args: {
  settings: EvmSettings;
  manifest: HederaDeploymentManifest;
  events: DurableIngestionStore;
  decisions: PostgresTraderDecisionStore;
  db: TransactionalSqlClient;
  evmTraderPrivateKey: string;
  treasurySignerPrivateKey?: string;
  hederaTraderPrivateKey?: string;
  x402: ResearchX402Service;
  keyRing: ResearchKeyRing;
  benefitToken?: string;
  paused: () => boolean;
  now?: () => Date;
  fetchImpl?: typeof fetch;
}): Promise<ManagedTradingRuntime> {
  const { settings, manifest, decisions, events, paused, x402, keyRing } = args;
  const fetchImpl = args.fetchImpl ?? globalThis.fetch;
  const now = args.now ?? (() => new Date());
  const treasury = new PostgresTreasuryStore(args.db);
  const evmScope = { network: settings.network, payer: settings.payerEvmAddress };

  const syncEvmBalances = async () => {
    try {
      const assets = await evmFundingBalances(settings, fetchImpl);
      await treasury.syncConfirmedBalances(evmScope, toConfirmedBalanceMap(assets));
    } catch {
      // Keep existing confirmed balance on transient RPC errors.
    }
  };
  if (await treasury.readPause(evmScope) === undefined) {
    await treasury.initializeFunding({
      ...evmScope,
      assets: await evmFundingBalances(settings, fetchImpl),
      purchaseSlotLimits: new Map(),
    });
  } else {
    await syncEvmBalances();
  }

  const mirror = createHederaMirrorClient({
    baseUrl: manifest.mirrorNodeUrl,
    fetchImpl: (input, init) => fetchImpl(input, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'error' }),
  });

  const hederaGateway = args.hederaTraderPrivateKey && manifest.accountsProvisioned
    && manifest.accounts.trader.accountId !== null && manifest.accounts.trader.evmAddress !== null
    ? createHederaTraderGateway({
        config: {
          payer: settings.hederaBuyerAccountId,
          payerEvmAddress: manifest.accounts.trader.evmAddress,
          routerId: manifest.saucerSwap.routerId,
          routerAddress: manifest.saucerSwap.routerAddress,
          rpcUrl: manifest.jsonRpcUrl,
          researchRecipient: settings.researchRecipientAccountId,
          paymentAsset: settings.paymentAsset,
          paymentFeeBaseUnits: settings.paymentFeeBaseUnits,
          researchBudgetBaseUnits: settings.trade.research.remainingBudgetBaseUnits,
          swap: {
            poolAddress: '0x' + '0'.repeat(40),
            inputAddress: '0x' + '0'.repeat(40),
            outputAddress: '0x' + '0'.repeat(40),
            inputTokenId: manifest.tokens.usdc.tokenId,
            outputTokenId: manifest.tokens.whbar.tokenId,
            feePips: 1500,
            maxFeeBaseUnits: '1',
            gas: 100_000,
          },
        },
        privateKey: args.hederaTraderPrivateKey,
        treasury,
        mirror,
        paused,
        now,
        fetchImpl,
      })
    : undefined;

  const evmGateway = createUniswapV4TraderGateway({
    config: {
      network: settings.network,
      chainId: settings.chainId,
      rpcUrl: settings.quotes.execution.rpcUrl,
      explorerTxBaseUrl: settings.explorerTxBaseUrl,
      payerEvmAddress: settings.payerEvmAddress,
      universalRouterAddress: settings.universalRouterAddress,
      permit2Address: settings.permit2Address,
      pool: settings.quotes.execution.pool,
      poolId: settings.quotes.market.uniswapExecution?.poolId ?? '',
      inputAddress: settings.inputAddress,
      outputAddress: settings.outputAddress,
      inputAssetKey: settings.inputAssetKey,
      maxGasFeeWei: settings.maxGasFeeWei,
      gasLimit: settings.gasLimit,
    },
    privateKey: args.evmTraderPrivateKey,
    ...(args.treasurySignerPrivateKey === undefined ? {} : { treasurySignerPrivateKey: args.treasurySignerPrivateKey }),
    treasury,
    paused,
    now,
    fetchImpl,
  });

  const evmReward = settings.testnetReward;
  const estimateEvmReward = evmReward && createEvmTestnetBenefitEstimator({
    ...evmReward,
    outputAsset: settings.outputAssetKey,
    referencePoolId: settings.quotes.market.reference.poolId,
    executionPoolId: settings.quotes.market.uniswapExecution?.poolId ?? '',
    maxReferenceShortfallBps: settings.trade.maxReferenceShortfallBps,
    maxQuoteAgeMs: settings.trade.maxQuoteAgeMs,
    fetchImpl,
    nowMs: () => now().getTime(),
  });

  const quotes = createUniswapV4LiveQuoteProvider(settings.quotes, fetchImpl);

  async function deliver(order: ResearchOrder, payment: { status: 'UNKNOWN' } | { status: 'FAILED'; reason?: 'RESEARCH_PAYMENT_FAILED' | 'RESEARCH_RESERVATION_REJECTED' | 'OPERATOR_PAUSED' } | { status: 'SETTLED'; proof: Parameters<typeof x402.handlePurchaseRequest>[0]['paymentProof'] }) {
    if (payment.status !== 'SETTLED') return payment;
    const event = await events.getEventById(order.offer.eventId);
    if (event === undefined) return { status: 'UNKNOWN' } as const;
    const result = await x402.handlePurchaseRequest({ ...order, paymentProof: payment.proof }, {
      verifiedRecovery: { offer: order.offer, event },
    });
    return result.status === 200
      ? { status: 'PURCHASED', response: result.body } as const
      : { status: 'UNKNOWN' } as const;
  }

  const adapters: PaidTraderAdapters = {
    dataSource: 'live',
    events,
    decisions,
    quotes,
    now,
    research: {
      findOffer(event) {
        const offer = x402.getOffer(`offer:${event.id}`);
        return Promise.resolve(offer?.keyId === keyRing.getActiveVerificationKey().keyId ? offer : undefined);
      },
      async purchase(order) {
        if (hederaGateway === undefined) {
          return { status: 'FAILED', reason: 'RESEARCH_PAYMENT_FAILED' };
        }
        return deliver(order, await hederaGateway.pay(order));
      },
      async lookup(order) {
        if (hederaGateway === undefined) {
          return { status: 'FAILED', reason: 'RESEARCH_PAYMENT_FAILED' };
        }
        const observed = await hederaGateway.lookupPayment(order);
        if (observed.status !== 'UNKNOWN' || paused() || await hederaGateway.paymentWasStaged(order)) {
          return deliver(order, observed);
        }
        return deliver(order, await hederaGateway.pay(order));
      },
      resolveTrustedKey: keyRing.resolveVerificationKey,
    },
    swap: {
      async sizeLimits() {
        const capacity = await treasury.readCapacity(evmScope, settings.inputAssetKey);
        return {
          mandateBaseUnits: String(capacity.perActionLimit),
          liquidityBaseUnits: settings.liquidityBaseUnits,
          spendableBaseUnits: String(capacity.balance),
        };
      },
      async estimate({ signal, quotes: snapshots, researchReceipt, minimumOutBaseUnits }) {
        const request = {
          eventId: signal.payload.eventId,
          outcome: signal.payload.outcome,
          snapshots,
          minimumOutBaseUnits,
          priceBaseUnits: researchReceipt.amountBaseUnits,
          paymentAsset: researchReceipt.asset,
          outputAsset: settings.outputAssetKey,
        };
        try {
          if (estimateEvmReward !== undefined) {
            return await estimateEvmReward(request);
          }
          if (settings.benefitUrl === undefined) return undefined;
          const response = readObject(await json(settings.benefitUrl, fetchImpl, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(args.benefitToken ? { authorization: `Bearer ${args.benefitToken}` } : {}),
            },
            body: JSON.stringify(request),
          }), 'benefit estimate');
          const validUntil = readIsoUtcTimestamp(response.validUntil, 'estimate expiry');
          if (
            response.eventId !== signal.payload.eventId
            || response.outputAsset !== settings.outputAssetKey
            || response.minimumOutBaseUnits !== minimumOutBaseUnits
            || Date.parse(validUntil) <= now().getTime()
          ) {
            return undefined;
          }
          return {
            grossBenefitBaseUnits: readDecimalBaseUnits(response.grossBenefitBaseUnits, 'gross benefit'),
            researchCostBaseUnits: readPositiveBaseUnits(response.researchCostBaseUnits, 'research cost'),
            executionCostBaseUnits: readDecimalBaseUnits(response.executionCostBaseUnits, 'execution cost'),
            evidence: readNonEmptyString(response.evidence, 'benefit evidence'),
            validUntil,
          };
        } catch {
          return undefined;
        }
      },
      allocateTransactionId: (decisionId) => Promise.resolve(evmGateway.allocateTransactionId(decisionId)),
      submit: (intent) => evmGateway.swap(intent),
      async lookup(intent) {
        const observed = await evmGateway.lookupSwap(intent);
        if (observed.status !== 'UNKNOWN' || paused() || await evmGateway.swapWasStaged(intent)) {
          return observed;
        }
        return evmGateway.swap(intent);
      },
    },
  };

  return {
    venue: 'uniswap-v4',
    market: settings.quotes.market,
    close(): void {
      hederaGateway?.close();
      evmGateway.close();
    },
    async runCycle(filter?: TraderCycleFilter) {
      if (!paused()) {
        await syncEvmBalances();
      }
      const allowed = filter?.allowedEventIds;
      const recoverable = await decisions.listRunnableEvents('recover');
      const queued = allowed ? recoverable.filter((eventId) => allowed.has(eventId)) : recoverable;
      const candidates = paused() ? [] : await decisions.listRunnableEvents('evaluate');
      const ready = allowed ? candidates.filter((eventId) => allowed.has(eventId)) : candidates;
      let completed = 0;
      let errors = 0;
      for (const eventId of [...queued, ...ready]) {
        try {
          const event = await events.getEventById(eventId);
          const topic = event?.kind === 'wallet_swap' ? 'confirmed-wallet-swap' : 'official-announcement';
          const result = await runPaidResearchTrade({
            ...settings.trade,
            eventId,
            research: { ...settings.trade.research, topic },
          }, adapters);
          if (result?.phase === 'COMPLETE') completed += 1;
        } catch {
          errors += 1;
        }
      }
      return { attempted: queued.length + ready.length, completed, errors };
    },
  };
}

export function createMultiVenueTradingRuntime(args: {
  hedera?: ManagedTradingRuntime;
  evm?: ManagedTradingRuntime;
  events: Pick<DurableIngestionStore, 'getEventById'>;
  decisions: Pick<PostgresTraderDecisionStore, 'read' | 'listRunnableEvents'>;
}) {
  const { hedera, evm, events, decisions } = args;
  const executionVenues: ('saucerswap-v2' | 'uniswap-v4')[] = [
    ...(hedera === undefined ? [] : ['saucerswap-v2' as const]),
    ...(evm === undefined ? [] : ['uniswap-v4' as const]),
  ];

  return {
    executionVenues,
    close(): void {
      hedera?.close();
      evm?.close();
    },
    async runCycle(): Promise<{ attempted: number; completed: number; errors: number }> {
      if (hedera !== undefined && evm === undefined) {
        return hedera.runCycle();
      }
      if (evm !== undefined && hedera === undefined) {
        return evm.runCycle();
      }
      if (hedera === undefined && evm === undefined) {
        return { attempted: 0, completed: 0, errors: 0 };
      }

      const [recoverable, candidates] = await Promise.all([
        decisions.listRunnableEvents('recover'),
        decisions.listRunnableEvents('evaluate'),
      ]);
      const hederaIds = new Set<string>();
      const evmIds = new Set<string>();

      for (const eventId of recoverable) {
        const record = await decisions.read(`decision:live:${eventId}`);
        if (record?.baseline.input.market.executionVenue === 'uniswap-v4') {
          evmIds.add(eventId);
        } else {
          hederaIds.add(eventId);
        }
      }

      for (const eventId of candidates) {
        const record = await decisions.read(`decision:live:${eventId}`);
        if (record?.baseline.input.market.executionVenue === 'uniswap-v4') {
          evmIds.add(eventId);
          continue;
        }
        if (record !== undefined) {
          hederaIds.add(eventId);
          continue;
        }
        const event = await events.getEventById(eventId);
        if (evm !== undefined && event !== undefined && matchesMarketAsset(event.asset, evm.market)) {
          evmIds.add(eventId);
        } else {
          hederaIds.add(eventId);
        }
      }

      const [hederaResult, evmResult] = await Promise.all([
        hedera?.runCycle({ allowedEventIds: hederaIds }) ?? Promise.resolve({ attempted: 0, completed: 0, errors: 0 }),
        evm?.runCycle({ allowedEventIds: evmIds }) ?? Promise.resolve({ attempted: 0, completed: 0, errors: 0 }),
      ]);

      return {
        attempted: hederaResult.attempted + evmResult.attempted,
        completed: hederaResult.completed + evmResult.completed,
        errors: hederaResult.errors + evmResult.errors,
      };
    },
  };
}

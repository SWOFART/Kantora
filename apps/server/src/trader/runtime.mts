import type { HederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import {
  readDecimalBaseUnits, readIsoUtcTimestamp, readNonEmptyString, readObject, readPositiveBaseUnits,
} from '../../../../packages/contracts/src/canonical-json.mts';
import { createHederaTraderGateway } from '../hedera/trader-gateway.mts';
import type { DurableIngestionStore } from '../ingestion/event-store.mts';
import { createHederaMirrorClient } from '../ingestion/live-fetchers.mts';
import type { TransactionalSqlClient } from '../persistence/postgres-stores.mts';
import { PostgresTraderDecisionStore } from '../persistence/postgres-trader-store.mts';
import { PostgresTreasuryStore } from '../persistence/postgres-treasury-store.mts';
import type { ResearchKeyRing } from '../research/signer.mts';
import type { ResearchX402Service } from '../research/x402-service.mts';
import { DirectXStore, runDirectXCycle } from './direct-x.mts';
import { createLiveQuoteProvider } from './live-quotes.mts';
import { runPaidResearchTrade, type PaidTraderAdapters, type ResearchOrder } from './paid-research-trader.mts';
import type { parseTradingRuntimeConfig } from './runtime-config.mts';
import { createTestnetBenefitEstimator } from './testnet-benefit.mts';

type Settings = ReturnType<typeof parseTradingRuntimeConfig>;

async function json(url: string, fetchImpl: typeof fetch, init?: RequestInit): Promise<unknown> {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!response.ok) throw new Error(`Trading integration returned HTTP ${String(response.status)}`);
  return response.json() as Promise<unknown>;
}

function balance(value: unknown): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return BigInt(readDecimalBaseUnits(value, 'confirmed balance'));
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
}) {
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
  if (await treasury.readPause(scope) === undefined) {
    await treasury.initializeFunding({
      ...scope, assets: await fundingBalances(settings, manifest.mirrorNodeUrl, fetchImpl),
      purchaseSlotLimits: new Map(),
    });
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
    close: gateway.close,
    async runCycle() {
      const recoverable = await decisions.listRunnableEvents('recover');
      const queued = reward ? recoverable.filter((eventId) => eventId === reward.eventId) : recoverable;
      const candidates = paused() ? [] : await decisions.listRunnableEvents('evaluate');
      const ready = reward ? candidates.filter((eventId) => eventId === reward.eventId) : candidates;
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

import assert from 'node:assert/strict';
import test from 'node:test';
import { deserialize, serialize } from 'node:v8';

import {
  fixtureUnsupportedClaim,
  fixtureVerifiedAnnouncement,
} from '../../../packages/contracts/fixtures/events.mts';
import {
  fixtureExpiredSignedSignal,
  fixturePaymentReceipt,
  fixtureSignalOffer,
  fixtureSignalVerificationKey,
  fixtureTamperedSignedSignal,
  fixtureValidSignedSignal,
} from '../../../packages/contracts/fixtures/signed-signals.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { createHederaMirrorClient } from '../src/ingestion/live-fetchers.mts';
import { createHederaMirrorX402Verifier } from '../src/research/hedera-x402-verifier.mts';
import { generateEd25519KeyPair, ResearchKeyRing } from '../src/research/signer.mts';
import { ResearchX402Service } from '../src/research/x402-service.mts';
import { runPaidResearchTrade } from '../src/trader/paid-research-trader.mts';
import { reserveIntent, stageSigning } from '../src/treasury/reservations.mts';

const event = fixtureVerifiedAnnouncement;
const initialClock = Date.parse('2026-12-01T10:01:30Z');
const market = {
  direction: 'BUY',
  reference: {
    network: 'ethereum', chainId: 1, poolId: 'fixture-reference-pool',
    input: { address: '0x1111111111111111111111111111111111111111', decimals: 18 },
    output: { address: '0x2222222222222222222222222222222222222222', decimals: 18 },
  },
  saucerSwap: {
    network: 'hedera-testnet', chainId: 296, poolId: 'fixture-saucer-pool',
    input: { address: '0.0.900011', decimals: 6 },
    output: { address: event.asset.address, decimals: event.asset.decimals },
  },
};

const trade = {
  eventId: event.id,
  market,
  research: {
    buyer: fixturePaymentReceipt.buyer,
    topic: fixtureSignalOffer.topic,
    issuerId: fixtureSignalOffer.issuerId,
    maxPriceBaseUnits: fixtureSignalOffer.priceBaseUnits,
    remainingBudgetBaseUnits: fixtureSignalOffer.priceBaseUnits,
    expectedPaymentAsset: fixtureSignalOffer.paymentAsset,
    expectedNetwork: fixtureSignalOffer.network,
    expectedRecipient: fixtureSignalOffer.recipient,
  },
  requestedAmountBaseUnits: '2000000',
  maxQuoteAgeMs: 30_000,
  maxReferenceShortfallBps: 100,
  maxSlippageBps: 100,
  swapTtlMs: 20_000,
  minimumBenefitBaseUnits: '50',
};

function decisionStore() {
  const records = new Map();
  const clone = (record) => deserialize(serialize(record));
  return {
    records,
    async insertOrGetCandidate(candidate) {
      const { id, eventId, dataSource } = candidate;
      return { id, eventId, dataSource };
    },
    async read(decisionId) {
      return clone(records.get(decisionId));
    },
    async save(phase, next) {
      const prior = records.get(next.decision.id);
      if (prior?.phase !== phase) {
        assert.ok(prior);
        return { saved: false, record: clone(prior) };
      }
      records.set(next.decision.id, clone(next));
      return { saved: true, record: clone(next) };
    },
  };
}

async function setup(options = {}) {
  const records = decisionStore();
  const events = new InMemoryDurableIngestionStore();
  const sourceEvent = options.event ?? event;
  await events.persistEventsWithCursor({
    sourceId: sourceEvent.sourceId, cursor: null, events: [sourceEvent], completedAt: sourceEvent.observedAt,
  });
  let time = initialClock;
  let spendable = trade.requestedAmountBaseUnits;
  let submittedIntent;
  const now = () => new Date(time);
  const calls = { bought: 0, purchaseLookup: 0, submitted: 0, swapLookup: 0, quoted: 0 };
  const decisionId = `decision:fixture:${sourceEvent.id}`;

  function paid(order) {
    return {
      status: 'PURCHASED',
      response: {
        offerId: order.offerId,
        receipt: {
          ...fixturePaymentReceipt,
          idempotencyKey: order.idempotencyKey,
          settledAt: now().toISOString(),
          ...options.receipt,
        },
        signal: options.signal ?? fixtureValidSignedSignal,
        verificationKey: fixtureSignalVerificationKey,
        publicationPermission: false,
        replayed: false,
      },
    };
  }

  function confirmed(intent) {
    return {
      status: 'CONFIRMED',
      receipt: {
        transactionId: intent.transactionId,
        actualOutBaseUnits: intent.quote.amountOutBaseUnits,
        fee: { asset: 'HBAR', amountBaseUnits: '7' },
        evidenceUrl: 'https://example.test/fixture-receipt',
        ...options.swapReceipt,
      },
    };
  }

  const adapters = {
    dataSource: options.dataSource ?? 'fixture',
    events,
    decisions: records,
    now,
    quotes: {
      async quote(venue, route, amountInBaseUnits) {
        calls.quoted += 1;
        const out = venue === 'uniswap-v4'
          ? BigInt(amountInBaseUnits) * (options.referencePremium ? 2n : 1n) / 2n
          : BigInt(amountInBaseUnits) * 50n;
        const stale = (options.staleInitially || (options.staleAfterPayment && calls.bought > 0));
        return {
          route,
          amountInBaseUnits,
          amountOutBaseUnits: String(out),
          observedAt: new Date(time - (stale ? trade.maxQuoteAgeMs : 0)).toISOString(),
          fee: { asset: 'HBAR', amountBaseUnits: '5' },
        };
      },
    },
    research: {
      async findOffer() {
        assert.equal((await records.read(decisionId)).phase, 'BASELINE');
        return options.offer ?? fixtureSignalOffer;
      },
      async purchase(order) {
        const saved = await records.read(decisionId);
        assert.equal(saved.phase, 'RESEARCH_PENDING');
        assert.equal(saved.baseline.action, 'SKIP');
        assert.equal(saved.baseline.quotes.saucerSwap.amountInBaseUnits, trade.requestedAmountBaseUnits);
        assert.equal(saved.order.payloadHash, order.payloadHash);
        calls.bought += 1;
        if (options.spendableAfterPayment !== undefined) spendable = options.spendableAfterPayment;
        if (options.paymentTimeout) throw new Error('simulated payment timeout');
        return paid(order);
      },
      async lookup(order) {
        calls.purchaseLookup += 1;
        return options.paymentTimeout ? paid(order) : { status: 'UNKNOWN' };
      },
      resolveTrustedKey(issuerId, keyId) {
        return issuerId === fixtureSignalVerificationKey.issuerId && keyId === fixtureSignalVerificationKey.keyId
          ? fixtureSignalVerificationKey : undefined;
      },
    },
    swap: {
      async sizeLimits() {
        return { mandateBaseUnits: '2000000', liquidityBaseUnits: '3000000', spendableBaseUnits: spendable };
      },
      async estimate() {
        return options.noEstimate ? undefined : {
          grossBenefitBaseUnits: '200',
          researchCostBaseUnits: '100',
          executionCostBaseUnits: '20',
          evidence: 'fixture conservative value and actual payment conversion',
          ...options.estimate,
        };
      },
      async allocateTransactionId() {
        return 'fixture-transaction-1';
      },
      async submit(intent) {
        const saved = await records.read(decisionId);
        assert.equal(saved.phase, 'SWAP_PENDING');
        assert.deepEqual(saved.intent, intent);
        const { route, fee, amountInBaseUnits } = intent.quote;
        const balance = (amount) => ({
          confirmedBalance: amount, dailyLimit: amount, perActionLimit: amount, feeReserve: 0n,
        });
        const reservation = reserveIntent({
          network: route.network,
          payer: trade.research.buyer,
          assets: new Map([[route.input.address, balance(BigInt(spendable))], [fee.asset, balance(100n)]]),
          purchaseSlotLimits: new Map(),
          reservations: [],
        }, {
          network: route.network,
          payer: trade.research.buyer,
          payee: route.poolId,
          asset: route.input.address,
          amount: BigInt(amountInBaseUnits),
          feeAsset: fee.asset,
          expectedFee: BigInt(fee.amountBaseUnits),
          operation: 'SWAP',
          idempotencyKey: intent.decisionId,
        }, now());
        assert.equal(reservation.status, 'CREATED');
        const staged = stageSigning(reservation.reservation, options.paused === true, intent.transactionId);
        if (staged.status === 'PAUSED') return { status: 'FAILED', reason: 'OPERATOR_PAUSED' };
        assert.equal(staged.status, 'STAGED');
        submittedIntent = intent;
        calls.submitted += 1;
        if (options.swapTimeout) throw new Error('simulated swap timeout');
        return confirmed(intent);
      },
      async lookup(intent) {
        calls.swapLookup += 1;
        assert.equal(intent.transactionId, submittedIntent.transactionId);
        return confirmed(intent);
      },
    },
  };
  return { adapters, calls, decisionId, advance: (ms) => { time += ms; } };
}

test('uses the #8 x402 service and keeps payment and simulated swap receipts separate', async () => {
  const { adapters, calls, decisionId } = await setup({ spendableAfterPayment: '1000000' });
  const mockPurchase = adapters.research.purchase;
  const keyRing = new ResearchKeyRing(await generateEd25519KeyPair({
    issuerId: fixtureSignalOffer.issuerId, keyId: 'fixture-integration-key', validFrom: '2026-12-01T00:00:00Z',
  }));
  const consensusTimestamp = `${String(initialClock / 1000)}.000000001`;
  const paymentTransactionId = `${fixturePaymentReceipt.buyer}@${consensusTimestamp}`;
  let mirrorReads = 0;
  const mirrorClient = createHederaMirrorClient({
    async fetchImpl() {
      mirrorReads += 1;
      return globalThis.Response.json({
        transactions: [{
          transaction_id: paymentTransactionId,
          consensus_timestamp: consensusTimestamp,
          result: 'SUCCESS',
          token_transfers: [
            { token_id: fixtureSignalOffer.paymentAsset, account: fixturePaymentReceipt.buyer, amount: -50_000 },
            { token_id: fixtureSignalOffer.paymentAsset, account: fixtureSignalOffer.recipient, amount: 50_000 },
          ],
        }],
      });
    },
  });
  const service = new ResearchX402Service({
    keyRing,
    now: () => adapters.now().toISOString(),
    inferenceProvider: {
      async infer({ untrustedEventData }) {
        return {
          rawOutput: { outcome: 'BUY', summary: 'Fixture BUY', evidenceUrl: untrustedEventData.evidenceUrl },
          metadata: {
            model: 'fixture', network: 'rhizo-testnet', latencyMs: 0,
            cost: { asset: 'USDC', amountBaseUnits: '0' },
          },
        };
      },
    },
    paymentVerifier: createHederaMirrorX402Verifier({ mirrorClient }),
  });
  const offer = service.publishOffer({ ...fixtureSignalOffer, event });
  adapters.research.resolveTrustedKey = keyRing.resolveVerificationKey;
  adapters.research.findOffer = async () => offer;
  adapters.research.purchase = async (order) => {
    await mockPurchase(order);
    const result = await service.handlePurchaseRequest({
      ...order,
      paymentProof: {
        txId: paymentTransactionId,
        payer: order.buyer,
        recipient: offer.recipient,
        network: offer.network,
        asset: offer.paymentAsset,
        amountBaseUnits: offer.priceBaseUnits,
      },
    });
    assert.equal(result.status, 200);
    return { status: 'PURCHASED', response: result.body };
  };

  const result = await runPaidResearchTrade(trade, adapters);
  assert.equal(result.phase, 'COMPLETE');
  assert.equal(result.decision.id, decisionId);
  assert.equal(result.result.action, 'RESIZE');
  assert.equal(result.intent.quote.amountInBaseUnits, '1000000');
  assert.equal(result.intent.minimumOutBaseUnits, '49500000');
  assert.equal(result.evaluation.quotes.reference.amountInBaseUnits, '1000000000000000000');
  assert.equal(result.baseline.quotes.saucerSwap.amountInBaseUnits, '2000000');
  assert.equal(result.researchReceipt.receiptId, `hedera-x402:${paymentTransactionId}`);
  assert.equal(result.result.swapReceipt.transactionId, 'fixture-transaction-1');
  assert.equal(result.result.swapReceipt.actualOutBaseUnits, '50000000');
  assert.equal(result.result.swapReceipt.fee.amountBaseUnits, '7');
  assert.deepEqual(await runPaidResearchTrade(trade, adapters), result);
  assert.equal(mirrorReads, 1);
  assert.equal(calls.submitted, 1);
});

for (const [label, options, reason, bought] of [
  ['tampered signature', { signal: fixtureTamperedSignedSignal }, 'INVALID_SIGNATURE', 1],
  ['expired signal', { signal: fixtureExpiredSignedSignal }, 'SIGNAL_EXPIRED', 1],
  ['stale baseline quote', { staleInitially: true }, 'STALE_QUOTE', 0],
  ['stale refreshed quote', { staleAfterPayment: true }, 'STALE_QUOTE', 1],
  ['execution shortfall against the normalized reference', { referencePremium: true }, 'REFERENCE_PRICE_LIMIT', 0],
  ['missing estimate', { noEstimate: true }, 'EXPECTED_BENEFIT_UNAVAILABLE', 1],
  ['benefit below costs', { estimate: { grossBenefitBaseUnits: '80' } }, 'INSUFFICIENT_EXPECTED_BENEFIT', 1],
  ['Treasury pause', { paused: true }, 'OPERATOR_PAUSED', 1],
  ['receipt overcharge', { receipt: { amountBaseUnits: '50001' } }, 'PAYMENT_RECEIPT_MISMATCH', 1],
  ['irrelevant offer', { offer: { ...fixtureSignalOffer, eventId: 'other-event' } }, 'IRRELEVANT_RESEARCH_OFFER', 0],
]) {
  test(`skips ${label} with a concrete reason and zero swap submissions`, async () => {
    const { adapters, calls } = await setup(options);
    const result = await runPaidResearchTrade(trade, adapters);
    assert.equal(result.phase, 'COMPLETE');
    assert.deepEqual(result.result, { action: 'SKIP', reason });
    assert.equal(calls.bought, bought);
    assert.equal(calls.submitted, 0);
  });
}

test('rejects research above the remaining budget without purchase', async () => {
  const { adapters, calls } = await setup();
  const input = { ...trade, research: { ...trade.research, remainingBudgetBaseUnits: '49999' } };
  assert.deepEqual((await runPaidResearchTrade(input, adapters)).result,
    { action: 'SKIP', reason: 'RESEARCH_BUDGET_EXCEEDED' });
  assert.equal(calls.bought, 0);
});

test('payment and swap timeouts resume by lookup without broadcasting again', async () => {
  const { adapters, calls } = await setup({ paymentTimeout: true, swapTimeout: true });

  assert.equal((await runPaidResearchTrade(trade, adapters)).phase, 'RESEARCH_PENDING');
  const pending = await runPaidResearchTrade(trade, adapters);
  assert.equal(pending.phase, 'SWAP_PENDING');
  const result = await runPaidResearchTrade(trade, adapters);
  assert.equal(result.result.action, 'EXECUTE');
  assert.equal(result.result.swapReceipt.transactionId, pending.intent.transactionId);
  assert.deepEqual({ bought: calls.bought, lookup: calls.purchaseLookup }, { bought: 1, lookup: 1 });
  assert.deepEqual({ submitted: calls.submitted, lookup: calls.swapLookup }, { submitted: 1, lookup: 1 });
});

test('concurrent callers claim each dispatch at most once', async () => {
  const { adapters, calls } = await setup();
  const results = await Promise.all([
    runPaidResearchTrade(trade, adapters),
    runPaidResearchTrade(trade, adapters),
  ]);
  assert.ok(results.some((record) => record.phase === 'COMPLETE'));
  assert.equal(calls.bought, 1);
  assert.equal(calls.submitted, 1);
});

test('a mismatched swap receipt cannot complete the staged decision', async () => {
  const { adapters, calls } = await setup({ swapReceipt: { transactionId: 'other-transaction' } });
  const pending = await runPaidResearchTrade(trade, adapters);
  assert.equal(pending.phase, 'SWAP_PENDING');
  assert.equal((await runPaidResearchTrade(trade, adapters)).phase, 'SWAP_PENDING');
  assert.equal(calls.submitted, 1);
  assert.equal(calls.swapLookup, 1);
});

test('quote deadline is checked again after the transaction ID is allocated', async () => {
  const { adapters, calls, advance } = await setup();
  adapters.swap.allocateTransactionId = async () => {
    advance(trade.maxQuoteAgeMs);
    return 'fixture-delayed-transaction';
  };
  const result = await runPaidResearchTrade(trade, adapters);
  assert.deepEqual(result.result, { action: 'SKIP', reason: 'SWAP_DEADLINE_EXPIRED' });
  assert.equal(calls.submitted, 0);
});

test('ignores ineligible events and keeps fixture events out of live adapters', async () => {
  const ineligible = await setup({ event: fixtureUnsupportedClaim });
  assert.equal(await runPaidResearchTrade({ ...trade, eventId: fixtureUnsupportedClaim.id }, ineligible.adapters), null);
  const live = await setup({ dataSource: 'live' });
  assert.equal(await runPaidResearchTrade(trade, live.adapters), null);
  assert.equal(ineligible.calls.quoted + live.calls.quoted, 0);
});

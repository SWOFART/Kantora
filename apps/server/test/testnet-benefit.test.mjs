import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { parseTradingRuntimeConfig } from '../src/trader/runtime-config.mts';
import { createTestnetBenefitEstimator } from '../src/trader/testnet-benefit.mts';

test('testnet reward applies only to its approved event and quote guard', async () => {
  const load = async (name) => JSON.parse(await readFile(new URL(`../../../deployments/${name}`, import.meta.url), 'utf8'));
  const [config, manifest] = await Promise.all([load('trader-testnet.example.json'), load('hedera-testnet.manifest.json')]);
  const eventId = 'evt:hedera:live:0.0.7314364-1796487221-778252000:0';
  config.testnetReward = { eventId, commitment: 'Fixture commitment' };
  config.maxReferenceShortfallBps = 2200;
  config.research.budgetBaseUnits = '50000';
  delete config.benefitUrl;
  const settings = parseTradingRuntimeConfig(config, manifest, 'kantora-research-testnet');
  const { reference, saucerSwap } = settings.quotes.market;
  const nowMs = () => Date.parse('2026-12-06T03:30:50Z');
  const observedAt = '2026-12-06T03:30:48Z';
  const request = {
    eventId, outputAsset: '0.0.15058', paymentAsset: '0.0.429274', priceBaseUnits: '50000',
    minimumOutBaseUnits: '1902680',
    snapshots: {
      reference: { route: reference, amountInBaseUnits: '1000', amountOutBaseUnits: '2444718', observedAt },
      saucerSwap: {
        route: saucerSwap, amountInBaseUnits: '1000', amountOutBaseUnits: '1941511', observedAt,
        fee: { asset: 'HBAR', amountBaseUnits: '50000000' },
      },
    },
  };
  let tickerRequests = 0;
  const fetchImpl = () => {
    tickerRequests += 1;
    return Promise.resolve(globalThis.Response.json({
      error: [], result: { HBARUSD: { b: ['0.05'] }, USDCUSD: { a: ['1'] } },
    }, { headers: { date: new Date(nowMs()).toUTCString() } }));
  };
  const options = { ...settings.testnetReward, nowMs, fetchImpl };
  const estimate = createTestnetBenefitEstimator({ ...options, maxReferenceShortfallBps: 2200 });
  await assert.rejects(estimate({ ...request, eventId: `${eventId}:other` }), /Outside the approved testnet run/);
  const strict = createTestnetBenefitEstimator({ ...options, maxReferenceShortfallBps: 2000 });
  await assert.rejects(strict(request), /approved price or fee guards/);
  assert.equal(tickerRequests, 0);

  const result = await estimate(request);
  assert.equal(result.eventId, eventId);
  assert.equal(result.grossBenefitBaseUnits, '200000000');
  assert.equal(result.researchCostBaseUnits, '100000000');
  assert.equal(result.executionCostBaseUnits, '62000000');
  assert.equal(result.validUntil, '2026-12-06T03:31:33.000Z');
  assert.throws(() => parseTradingRuntimeConfig({
    ...config, research: { ...config.research, budgetBaseUnits: '100000' },
  }, manifest, 'kantora-research-testnet'), /one 0.05 USDC Research offer/);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import manifest from '../fixtures/hedera-market-deployment.json' with { type: 'json' };
import { fixtureHederaSettlementDeployment } from '../fixtures/hedera-settlement-deployment.mts';
import { parseHederaMarketDeployment, parseHederaSettlementDeployment } from '../src/hedera-market-deployment.mts';

test('reads the Trader and SaucerSwap fields from the deployment fixture', () => {
  const input = {
    ...manifest,
    accounts: { ...manifest.accounts, treasury: { accountId: '0.0.900002' } },
    deploymentNotes: 'Synthetic fixture',
  };

  assert.deepEqual(parseHederaMarketDeployment(input), manifest);
});

test('accepts a deployment with no separate quoter published', () => {
  const { poolVersion, routerAddress } = manifest.saucerSwap;
  const input = { ...manifest, saucerSwap: { poolVersion, routerAddress } };

  assert.deepEqual(parseHederaMarketDeployment(input), input);
});

test('rejects deployments for other chains or with missing Trader data', () => {
  assert.throws(() => parseHederaMarketDeployment({ ...manifest, chainId: 295 }), /chainId/);
  assert.throws(() => parseHederaMarketDeployment({ ...manifest, accounts: {} }), /accounts\.trader/);
});

test('rejects malformed association IDs and a zero router address', () => {
  const trader = { ...manifest.accounts.trader, associatedTokenIds: ['invalid'] };
  assert.throws(
    () => parseHederaMarketDeployment({ ...manifest, accounts: { trader } }),
    /associatedTokenIds\[0\]/,
  );

  const saucerSwap = { ...manifest.saucerSwap, routerAddress: '0x' + '0'.repeat(40) };
  assert.throws(() => parseHederaMarketDeployment({ ...manifest, saucerSwap }), /routerAddress/);
});

test('reads public settlement inputs while preserving the market projection', () => {
  const fixture = fixtureHederaSettlementDeployment;
  const input = {
    ...fixture,
    accounts: {
      ...fixture.accounts,
      treasury: { ...fixture.accounts.treasury, extraField: 'ignored' },
    },
  };

  assert.deepEqual(parseHederaSettlementDeployment(input), fixture);
  assert.deepEqual(parseHederaMarketDeployment(input), manifest);
});

test('requires public account data for all settlement roles on Hedera testnet', () => {
  const fixture = fixtureHederaSettlementDeployment;
  assert.throws(() => parseHederaSettlementDeployment(manifest), /accounts\.treasury/);
  assert.throws(() => parseHederaSettlementDeployment({ ...fixture, chainId: 295 }), /chainId/);
  assert.throws(
    () => parseHederaSettlementDeployment({ ...fixture, accounts: { ...fixture.accounts, research: undefined } }),
    /accounts\.research/,
  );
  assert.throws(() => parseHederaSettlementDeployment({
    ...fixture,
    accounts: { ...fixture.accounts, treasury: { ...fixture.accounts.treasury, associatedTokenIds: ['HBAR'] } },
  }), /accounts\.treasury\.associatedTokenIds\[0\]/);
});

test('rejects reused settlement accounts by numeric ID or case-insensitive EVM address', () => {
  const fixture = fixtureHederaSettlementDeployment;
  const { trader, research } = fixture.accounts;
  for (const treasury of [
    { ...fixture.accounts.treasury, accountId: trader.accountId },
    { ...fixture.accounts.treasury, evmAddress: '0x' + research.evmAddress.slice(2).toUpperCase() },
  ]) {
    assert.throws(
      () => parseHederaSettlementDeployment({ ...fixture, accounts: { ...fixture.accounts, treasury } }),
      /distinct accounts/,
    );
  }
});

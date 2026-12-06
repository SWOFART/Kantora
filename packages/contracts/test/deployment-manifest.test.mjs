import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  parseHederaDeploymentManifest,
  toHederaMarketDeployment,
  toHederaSettlementDeployment,
} from '../src/deployment-manifest.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = resolve(CURRENT_DIR, '..', '..', '..', 'deployments', 'hedera-testnet.manifest.json');

test('parses the committed Hedera testnet deployment manifest', () => {
  const raw = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const manifest = parseHederaDeploymentManifest(raw);

  assert.equal(manifest.chainId, 296);
  assert.equal(manifest.network, 'testnet');
  assert.equal(manifest.stagingUrl, 'https://kantora.kapustazh.dev');
  assert.equal(manifest.saucerSwap.poolVersion, 'v2');
  assert.equal(manifest.saucerSwap.routerId, '0.0.1414040');
  assert.equal(manifest.saucerSwap.quoterId, '0.0.1390002');
  assert.equal(manifest.tokens.whbar.tokenId, '0.0.15058');
  assert.equal(manifest.tokens.usdc.tokenId, '0.0.429274');
});

test('converts a provisioned deployment manifest to HederaMarketDeployment', () => {
  const raw = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const provisioned = parseHederaDeploymentManifest({
    ...raw,
    accountsProvisioned: true,
    accounts: {
      treasury: {
        ...raw.accounts.treasury,
        accountId: '0.0.910001',
        evmAddress: '0x00000000000000000000000000000000000de2b1',
      },
      trader: {
        ...raw.accounts.trader,
        accountId: '0.0.910002',
        evmAddress: '0x00000000000000000000000000000000000de2b2',
      },
      research: {
        ...raw.accounts.research,
        accountId: '0.0.910003',
        evmAddress: '0x00000000000000000000000000000000000de2b3',
      },
    },
  });

  const market = toHederaMarketDeployment(provisioned);
  assert.equal(market.chainId, 296);
  assert.equal(market.accounts.trader.accountId, '0.0.910002');
  assert.deepEqual(market.accounts.trader.associatedTokenIds, ['0.0.15058', '0.0.429274']);
  assert.equal(market.saucerSwap.routerAddress, '0x0000000000000000000000000000000000159398');
  const settlement = toHederaSettlementDeployment(provisioned);
  assert.equal(settlement.accounts.treasury.accountId, '0.0.910001');
  assert.equal(settlement.accounts.research.accountId, '0.0.910003');
  assert.deepEqual(settlement.accounts.trader, market.accounts.trader);
  assert.equal(settlement.chainId, 296);
  assert.throws(() => toHederaSettlementDeployment({ ...provisioned, accountsProvisioned: false }), /must be provisioned/);
});

test('rejects accountsProvisioned=true when any role account is null', () => {
  const raw = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  assert.throws(
    () =>
      parseHederaDeploymentManifest({
        ...raw,
        accountsProvisioned: true,
        accounts: {
          ...raw.accounts,
          research: {
            ...raw.accounts.research,
            accountId: null,
            evmAddress: null,
          },
        },
      }),
    /must be populated/,
  );
});

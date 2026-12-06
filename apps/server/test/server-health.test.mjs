/* global fetch */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { loadServerConfig } from '../src/config.mts';
import { createKantoraHttpServer } from '../src/http.mts';
import { createKantoraWorker } from '../src/worker.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = resolve(CURRENT_DIR, '..', '..', '..', 'deployments', 'hedera-testnet.manifest.json');

function createFakePool() {
  return {
    async query(sql) {
      if (sql.includes('schema_migrations')) {
        return { rows: [{ count: '1' }] };
      }
      if (sql.includes('COUNT(*)')) {
        return { rows: [{ count: '0' }] };
      }
      return { rows: [] };
    },
  };
}

test('GET /health and GET /manifest return clean public JSON without secrets', async () => {
  const manifest = parseHederaDeploymentManifest(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')));
  const pool = createFakePool();
  const worker = createKantoraWorker({
    pool,
    manifest,
    pollIntervalMs: 60_000,
    operatorPaused: false,
  });
  await worker.runCycle();

  const server = createKantoraHttpServer({
    pool,
    worker,
    manifest,
    stagingUrl: 'https://kantora.ikodo.dev',
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${String(address.port)}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert(!/private|secret|password|DATABASE_URL/i.test(healthText));

    const health = JSON.parse(healthText);
    assert.equal(health.status, 'ok');
    assert.equal(health.database.connected, true);
    assert.equal(health.database.appliedMigrations, 1);
    assert.equal(health.worker.cycleCount, 1);
    assert.equal(health.worker.modules.research.state, 'ready');
    assert.equal(health.worker.modules.trader.state, 'ready');
    assert.equal(health.worker.modules.treasury.state, 'ready');
    assert.equal(health.network.chainId, 296);

    const manifestRes = await fetch(`${baseUrl}/manifest`);
    assert.equal(manifestRes.status, 200);
    const manifestBody = await manifestRes.json();
    assert.equal(manifestBody.saucerSwap.routerId, '0.0.1414040');

    const llmsRes = await fetch(`${baseUrl}/llms.txt`);
    assert.equal(llmsRes.status, 200);
    assert.match(llmsRes.headers.get('content-type') ?? '', /^text\/markdown/i);
    const llmsText = await llmsRes.text();
    assert(!/private|secret|password|DATABASE_URL/i.test(llmsText));
    assert(llmsText.includes('https://kantora.ikodo.dev/research/offers'));
    assert(llmsText.includes('POST https://kantora.ikodo.dev/research/signals'));
    assert(llmsText.includes('https://kantora.ikodo.dev/research/keys'));
    assert(llmsText.includes('hedera:testnet'));
    assert(llmsText.includes('0.0.429274'));
    assert(llmsText.includes('PAYMENT-REQUIRED'));
    assert(llmsText.includes('PAYMENT-SIGNATURE'));

    const llmsHeadRes = await fetch(`${baseUrl}/llms.txt`, { method: 'HEAD' });
    assert.equal(llmsHeadRes.status, 200);
    assert.equal(await llmsHeadRes.text(), '');

    const postRes = await fetch(`${baseUrl}/health`, { method: 'POST' });
    assert.equal(postRes.status, 405);
  } finally {
    worker.stop();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test('GET /manifest overrides stagingUrl and loadServerConfig reads KANTORA_TRADER_CONFIG_JSON', async () => {
  const manifest = parseHederaDeploymentManifest(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')));
  const pool = createFakePool();
  const worker = createKantoraWorker({
    pool,
    manifest,
    pollIntervalMs: 60_000,
    operatorPaused: false,
  });
  const customStagingUrl = 'https://kantora.kapustazh.dev';
  const server = createKantoraHttpServer({
    pool,
    worker,
    manifest,
    stagingUrl: customStagingUrl,
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${String(address.port)}`;

  const env = globalThis.process.env;
  const prevDbUrl = env.DATABASE_URL;
  const prevTraderJson = env.KANTORA_TRADER_CONFIG_JSON;
  const prevRhizoAccountId = env.RHIZO_HEDERA_ACCOUNT_ID;
  const prevRhizoPrivateKey = env.RHIZO_HEDERA_PRIVATE_KEY;
  try {
    const manifestRes = await fetch(`${baseUrl}/manifest`);
    assert.equal(manifestRes.status, 200);
    const manifestBody = await manifestRes.json();
    assert.equal(manifestBody.stagingUrl, customStagingUrl);

    env.DATABASE_URL = 'postgres://kantora:test@127.0.0.1:5432/kantora';
    env.KANTORA_TRADER_CONFIG_JSON = '{"direction":"BUY"}';
    delete env.RHIZO_HEDERA_ACCOUNT_ID;
    delete env.RHIZO_HEDERA_PRIVATE_KEY;
    const config = loadServerConfig(resolve(CURRENT_DIR, '..', '..', '..'));
    assert.equal(config.tradingConfigJson, '{"direction":"BUY"}');
  } finally {
    if (prevDbUrl === undefined) {
      delete env.DATABASE_URL;
    } else {
      env.DATABASE_URL = prevDbUrl;
    }
    if (prevTraderJson === undefined) {
      delete env.KANTORA_TRADER_CONFIG_JSON;
    } else {
      env.KANTORA_TRADER_CONFIG_JSON = prevTraderJson;
    }
    if (prevRhizoAccountId === undefined) {
      delete env.RHIZO_HEDERA_ACCOUNT_ID;
    } else {
      env.RHIZO_HEDERA_ACCOUNT_ID = prevRhizoAccountId;
    }
    if (prevRhizoPrivateKey === undefined) {
      delete env.RHIZO_HEDERA_PRIVATE_KEY;
    } else {
      env.RHIZO_HEDERA_PRIVATE_KEY = prevRhizoPrivateKey;
    }
    worker.stop();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

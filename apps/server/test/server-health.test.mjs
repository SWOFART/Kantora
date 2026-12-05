/* global fetch */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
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

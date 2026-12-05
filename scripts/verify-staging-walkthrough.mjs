#!/usr/bin/env node
/* global fetch, AbortSignal, process, console */
import assert from 'node:assert/strict';

const baseUrl = (process.argv[2] ?? 'https://kantora.ikodo.dev').replace(/\/+$/, '');
const rootDomain = process.argv[3] ?? 'kantora.eth';

async function getJson(path) {
  const url = `${baseUrl}${path}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { url, status: res.status, headers: res.headers, text, json };
}

const checks = [];

async function runCheck(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    checks.push({ name, status: 'pass', durationMs: Date.now() - started, detail });
  } catch (error) {
    checks.push({
      name,
      status: 'fail',
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  }
}

await runCheck('GET /health', async () => {
  const res = await getJson('/health');
  assert.equal(res.status, 200);
  assert.equal(res.json?.database?.connected, true);
  assert.ok(res.json?.database?.appliedMigrations >= 7, `Expected >=7 migrations, got ${String(res.json?.database?.appliedMigrations)}`);
  assert.equal(res.json?.worker?.running, true);
  return {
    status: res.json.status,
    appliedMigrations: res.json.database.appliedMigrations,
    cycleCount: res.json.worker.cycleCount,
    accountsProvisioned: res.json.network.accountsProvisioned,
  };
});

await runCheck('GET /manifest', async () => {
  const res = await getJson('/manifest');
  assert.equal(res.status, 200);
  assert.equal(res.json?.network, 'testnet');
  assert.equal(res.json?.chainId, 296);
  assert.equal(res.json?.saucerSwap?.routerId, '0.0.1414040');
  return { routerId: res.json.saucerSwap.routerId, accountsProvisioned: res.json.accountsProvisioned };
});

await runCheck('GET /llms.txt', async () => {
  const res = await getJson('/llms.txt');
  assert.equal(res.status, 200);
  assert.match(res.text, /# Kantora/);
  assert.match(res.text, /\/agents\/\{ensName\}/);
  assert.match(res.text, /POST .*\/research\/signals/);
  return { bytes: res.text.length };
});

await runCheck('GET /agents (discovery directory)', async () => {
  const res = await getJson('/agents');
  assert.equal(res.status, 200);
  assert.equal(res.json?.chainId, 11155111);
  assert.ok(Array.isArray(res.json?.agents) && res.json.agents.length >= 4);
  return { rootDomain: res.json.rootDomain, count: res.json.agents.length };
});

await runCheck(`GET /agents/research.${rootDomain} (valid)`, async () => {
  const res = await getJson(`/agents/${encodeURIComponent(`research.${rootDomain}`)}`);
  assert.equal(res.status, 200);
  assert.equal(res.json?.status, 'resolved');
  assert.equal(res.json?.role, 'research');
  assert.match(res.json?.hcs14?.uaid ?? '', /^uaid:aid:kantora-research/);
  return { resolutionSource: res.json.resolutionSource, uaid: res.json.hcs14.uaid };
});

await runCheck(`GET /agents/missing.${rootDomain} (explicit 404 missing)`, async () => {
  const res = await getJson(`/agents/${encodeURIComponent(`missing.${rootDomain}`)}`);
  assert.equal(res.status, 404);
  assert.equal(res.json?.status, 'missing');
  assert.equal(res.json?.reason, 'ENS_NAME_NOT_FOUND');
  return { status: res.json.status, reason: res.json.reason };
});

await runCheck(`GET /agents/expired.${rootDomain} (explicit 410 expired)`, async () => {
  const res = await getJson(`/agents/${encodeURIComponent(`expired.${rootDomain}`)}`);
  assert.equal(res.status, 410);
  assert.equal(res.json?.status, 'expired');
  assert.equal(res.json?.reason, 'ENS_NAME_EXPIRED');
  return { status: res.json.status, expiredAt: res.json.expiredAt };
});

await runCheck('GET /sources & /sources/health', async () => {
  const [sources, health] = await Promise.all([getJson('/sources'), getJson('/sources/health')]);
  assert.equal(sources.status, 200);
  assert.equal(health.status, 200);
  return {
    sourcesCount: sources.json?.sources?.length ?? 0,
    healthSummary: health.json?.summary,
  };
});

await runCheck('POST /sources/wallet unauthenticated (explicit 403)', async () => {
  const res = await fetch(`${baseUrl}/sources/wallet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dataSource: 'live', network: 'hedera-testnet', address: '0.0.900099' }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(res.status, 403);
  return { status: res.status };
});

await runCheck('GET /events & GET /decisions', async () => {
  const [events, decisions] = await Promise.all([getJson('/events'), getJson('/decisions')]);
  assert.equal(events.status, 200);
  assert.equal(decisions.status, 200);
  assert.equal(decisions.headers.get('x-kantora-trader-version'), 'kantora.trader.v1');
  return {
    eventsCount: events.json?.events?.length ?? 0,
    decisionsCount: decisions.json?.decisions?.length ?? 0,
  };
});

await runCheck('GET /research/keys & GET /research/offers', async () => {
  const [keys, offers] = await Promise.all([getJson('/research/keys'), getJson('/research/offers')]);
  assert.equal(keys.status, 200);
  assert.ok(
    offers.status === 200 || offers.status === 404 || offers.status === 503,
    `Unexpected offers status ${String(offers.status)}`,
  );
  return {
    keysStatus: keys.status,
    keysCount: keys.json?.keys?.length ?? 0,
    offersStatus: offers.status,
    x402OffersActive: offers.status === 200,
    offersCount: offers.json?.offers?.length ?? 0,
  };
});

console.log(
  JSON.stringify(
    {
      ok: process.exitCode !== 1,
      baseUrl,
      checkedAt: new Date().toISOString(),
      passed: checks.filter((c) => c.status === 'pass').length,
      total: checks.length,
      checks,
    },
    null,
    2,
  ),
);

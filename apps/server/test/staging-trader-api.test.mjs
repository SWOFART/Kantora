import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import {
  fixtureConfirmedWalletSwap,
  fixtureThirdPartyAttribution,
  fixtureVerifiedAnnouncement,
  fixtureWalletSource,
  fixtureXProfileSource,
} from '../../../packages/contracts/fixtures/events.mts';
import { createKantoraHttpServer } from '../src/http.mts';
import { createOwnerAuthResolver } from '../src/http/owner-auth.mts';
import { createResearchHttpHandler } from '../src/http/research-routes.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { InMemoryTrustedSourceStore } from '../src/ingestion/trusted-sources.mts';
import { PostgresTraderDecisionStore } from '../src/persistence/postgres-trader-store.mts';

test('staging serves published events and redacted decisions and preserves event URLs when the owner links a source', async (t) => {
  const ingestionStore = new InMemoryDurableIngestionStore();
  const trustedSources = new InMemoryTrustedSourceStore();
  await trustedSources.addWalletSource(fixtureWalletSource, { role: 'owner' });
  const ownerToken = 'local-test-owner-auth';
  const rows = new Map();
  const decisions = new PostgresTraderDecisionStore({
    async query(sql, params) {
      assert.match(sql, /WHERE d\.data_source = 'live'/);
      return { rows: params ? [rows.get(params[0])].filter(Boolean) : [...rows.values()] };
    },
  });
  const server = createKantoraHttpServer({
    ingestionStore, decisions,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore, trustedSources, liveSourcesOnly: true, resolveAuthContext: createOwnerAuthResolver(ownerToken),
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${String(server.address().port)}`;
  const read = (path) => globalThis.fetch(base + path);
  const post = (path, body, token) => globalThis.fetch(base + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  assert.equal((await post('/sources/wallet', fixtureWalletSource)).status, 403);
  assert.equal((await post('/sources/wallet', fixtureWalletSource, 'wrong-token')).status, 403);
  assert.equal((await post('/sources/wallet', fixtureWalletSource, ownerToken)).status, 400);
  assert.deepEqual((await (await read('/sources')).json()).sources, []);
  assert.equal((await read('/sources?dataSource=fixture')).status, 400);
  assert.equal((await read('/sources/links?dataSource=fixture')).status, 400);
  const wallet = await post('/sources/wallet', { ...fixtureWalletSource, dataSource: 'live' }, ownerToken);
  assert.equal(wallet.status, 201);
  const walletSource = (await wallet.json()).source;
  const event = { ...fixtureConfirmedWalletSwap, id: 'public:wallet-event', dataSource: 'live', sourceId: walletSource.id };
  for (const original of [event, fixtureVerifiedAnnouncement]) {
    await ingestionStore.persistEventsWithCursor({
      sourceId: original.sourceId, cursor: null, events: [original], completedAt: original.observedAt,
    });
  }
  const decisionId = `decision:live:${event.id}`;
  rows.set(decisionId, {
    id: decisionId, event_id: event.id, data_source: 'live', phase: 'COMPLETE',
    payload: {
      decision: { id: decisionId, eventId: event.id, dataSource: 'live' },
      phase: 'COMPLETE',
      baseline: {
        event, action: 'SKIP', amountInBaseUnits: '1000', reason: 'PAID_RESEARCH_REQUIRED',
        ruleVersion: 'paid-research-v1', input: { internal: 'private-input' },
      },
      researchReceipt: { receiptId: 'private-receipt' },
      result: { action: 'SKIP', reason: 'STALE_QUOTE' },
    },
  });

  const eventPath = `/events/${encodeURIComponent(event.id)}`;
  const before = await (await read(eventPath)).json();
  assert.equal(before.event.evidenceUrl, event.evidence.url);
  assert.deepEqual((await (await read('/events')).json()).events, [before.event]);
  assert.equal((await read(`/events/${fixtureVerifiedAnnouncement.id}`)).status, 404);
  const published = await (await read(`/decisions/${encodeURIComponent(decisionId)}`)).json();
  assert.deepEqual(published.decision, {
    id: decisionId, eventId: event.id, dataSource: 'live',
    ruleVersion: 'paid-research-v1', status: 'SKIPPED', action: 'SKIP', reason: { code: 'STALE_QUOTE' },
  });
  assert.deepEqual((await (await read('/decisions')).json()).decisions, [published.decision]);
  assert.equal(published.evidence.source.url, event.evidence.url);
  assert.equal(published.evidence.researchPayment, undefined);
  assert.equal(JSON.stringify(published).includes('private-input'), false);
  assert.equal((await read('/decisions/%ZZ')).status, 400);

  const x = await post('/sources/x', { ...fixtureXProfileSource, dataSource: 'live' }, ownerToken);
  assert.equal(x.status, 201);
  const xSource = (await x.json()).source;
  const link = {
    ...fixtureThirdPartyAttribution, dataSource: 'live', xSourceId: xSource.id, walletSourceId: walletSource.id,
  };
  assert.equal((await post('/sources/links', link)).status, 403);
  assert.equal((await post('/sources/links', {
    ...link, verificationStatus: 'cryptographically_verified',
  }, ownerToken)).status, 400);
  assert.equal((await post('/sources/links', link, ownerToken)).status, 201);
  assert.deepEqual(await (await read(eventPath)).json(), before);
  assert.deepEqual((await (await read('/events')).json()).events, [before.event]);
});

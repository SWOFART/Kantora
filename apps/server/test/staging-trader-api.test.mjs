import { signInAdmin } from './owner-session-fixture.mjs';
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
import { createOwnerSessions } from '../src/http/owner-auth.mts';
import { createResearchHttpHandler } from '../src/http/research-routes.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { InMemoryTrustedSourceStore } from '../src/ingestion/trusted-sources.mts';
import { PostgresTraderDecisionStore } from '../src/persistence/postgres-trader-store.mts';

test('staging keeps input events and decision checks owner-only and publishes settlement proof', async (t) => {
  const ingestionStore = new InMemoryDurableIngestionStore();
  const trustedSources = new InMemoryTrustedSourceStore();
  await trustedSources.addWalletSource(fixtureWalletSource, { role: 'owner' });
  const adminPassword = 'local-test-admin-password';
  const rows = new Map();
  const decisions = new PostgresTraderDecisionStore({
    async query(sql, params) {
      assert.match(sql, /WHERE d\.data_source = 'live'/);
      return { rows: params ? [rows.get(params[0])].filter(Boolean) : [...rows.values()] };
    },
  });
  const ownerSessions = createOwnerSessions(adminPassword);
  const server = createKantoraHttpServer({
    ingestionStore, decisions, resolveOwner: ownerSessions.resolve,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore, trustedSources, liveSourcesOnly: true, ownerSessions, resolveAuthContext: ownerSessions.resolve,
      getOwnerResearchHistory: async () => ({ purchases: [{ signalId: 'owner-signal' }] }),
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${String(server.address().port)}`;
  const ownerHeaders = await signInAdmin(base, adminPassword);
  const publicRead = (path) => globalThis.fetch(base + path);
  const read = (path) => globalThis.fetch(base + path, { headers: ownerHeaders });
  const post = (path, body, authHeaders) => globalThis.fetch(base + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify(body),
  });

  assert.equal((await post('/sources/wallet', fixtureWalletSource)).status, 403);
  assert.equal((await post('/sources/wallet', fixtureWalletSource, { authorization: 'Bearer local-test-admin-password' })).status, 403);
  assert.equal((await post('/sources/wallet', fixtureWalletSource, {cookie: ownerHeaders.cookie})).status, 403);
  assert.equal((await post('/sources/wallet', fixtureWalletSource, ownerHeaders)).status, 400);
  for (const path of ['/sources', '/sources/links', '/sources/health', '/events', '/api/events', '/news', '/api/owner/research']) {
    assert.equal((await publicRead(path)).status, 403, path);
  }
  assert.equal((await globalThis.fetch(base + '/api/events', { method: 'HEAD' })).status, 403);
  assert.deepEqual((await (await read('/api/owner/research')).json()).purchases, [{ signalId: 'owner-signal' }]);
  assert.deepEqual((await (await read('/sources')).json()).sources, []);
  assert.equal((await read('/sources?dataSource=fixture')).status, 400);
  assert.equal((await read('/sources/links?dataSource=fixture')).status, 400);
  const wallet = await post('/sources/wallet', { ...fixtureWalletSource, dataSource: 'live' }, ownerHeaders);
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
  assert.equal((await publicRead('/api' + eventPath)).status, 403);
  assert.equal((await publicRead(`/decisions/${encodeURIComponent(decisionId)}`)).status, 404);
  assert.deepEqual((await (await publicRead('/decisions')).json()).decisions, []);

  const swapId = 'decision:live:confirmed';
  const skip = rows.get(decisionId);
  const swapReceipt = { transactionId: 'settled-tx', evidenceUrl: 'https://hashscan.io/testnet/transaction/settled-tx' };
  rows.set(swapId, {
    ...skip, id: swapId,
    payload: {
      ...skip.payload, researchPublication: { permitted: true, verifiedSignal: { signature: 'paid-signal' } },
      result: { action: 'EXECUTE', swapReceipt },
    },
  });
  const publicDecisions = await (await publicRead('/api/decisions')).json();
  assert.deepEqual(publicDecisions.decisions.map((decision) => decision.id), [swapId]);
  const publicSwap = await (await publicRead(`/api/decisions/${encodeURIComponent(swapId)}`)).json();
  assert.deepEqual(publicSwap.evidence, {
    assessment: {
      sourceKind: 'wallet_swap', initialReason: 'PAID_RESEARCH_REQUIRED',
      paidResearch: true, budgetStatus: 'RESERVED',
    },
    swapReceipt,
  });
  const ownerSwap = await (await read(`/api/decisions/${encodeURIComponent(swapId)}`)).json();
  assert.equal(ownerSwap.evidence.signal.signature, 'paid-signal');
  assert.equal(ownerSwap.evidence.source.url, event.evidence.url);


  const x = await post('/sources/x', { ...fixtureXProfileSource, dataSource: 'live' }, ownerHeaders);
  assert.equal(x.status, 201);
  const xSource = (await x.json()).source;
  const link = {
    ...fixtureThirdPartyAttribution, dataSource: 'live', xSourceId: xSource.id, walletSourceId: walletSource.id,
  };
  assert.equal((await post('/sources/links', link)).status, 403);
  assert.equal((await post('/sources/links', {
    ...link, verificationStatus: 'cryptographically_verified',
  }, ownerHeaders)).status, 400);
  assert.equal((await post('/sources/links', link, ownerHeaders)).status, 201);
  assert.deepEqual(await (await read(eventPath)).json(), before);
  assert.deepEqual((await (await read('/events')).json()).events, [before.event]);
  assert.equal((await globalThis.fetch(base + '/api/owner/session', { headers: ownerHeaders })).status, 200);
  assert.equal((await globalThis.fetch(base + '/api/owner/session', { method: 'DELETE', headers: ownerHeaders })).status, 204);
  assert.equal((await globalThis.fetch(base + '/api/owner/session', { headers: ownerHeaders })).status, 403);

});

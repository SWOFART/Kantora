import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHederaDeploymentManifest } from '@kantora/contracts/deployment-manifest';
import { createKantoraHttpServer } from '../src/http.mts';
import { createOwnerSessions } from '../src/http/owner-auth.mts';
import { createResearchHttpHandler } from '../src/http/research-routes.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { handleManualImport } from '../src/ingestion/manual-import.mts';
import { InMemoryTrustedSourceStore } from '../src/ingestion/trusted-sources.mts';
import { PostgresTreasuryStore } from '../src/persistence/postgres-treasury-store.mts';
import { createKantoraWorker } from '../src/worker.mts';
import { signInAdmin } from './owner-session-fixture.mjs';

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

function createInMemoryTreasurySqlClient() {
  const scopes = new Map([
    ['hedera-testnet:0.0.11754702', { network: 'hedera-testnet', payer: '0.0.11754702', operator_paused: false }],
  ]);
  const budgets = new Map([
    [
      'hedera-testnet:0.0.11754702:0.0.429274',
      {
        network: 'hedera-testnet',
        payer: '0.0.11754702',
        asset: '0.0.429274',
        confirmed_balance: '150000',
        fee_reserve: '10000',
        per_action_limit: '50000',
        daily_limit: '100000',
      },
    ],
  ]);

  const executor = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT operator_paused FROM treasury_funding_scopes WHERE operator_paused = TRUE')) {
        const paused = [...scopes.values()].some((row) => row.operator_paused);
        return { rows: paused ? [{ operator_paused: true }] : [] };
      }
      if (normalized.startsWith('UPDATE treasury_funding_scopes SET operator_paused = $1 RETURNING payer')) {
        const nextPaused = Boolean(params[0]);
        const returning = [];
        for (const row of scopes.values()) {
          row.operator_paused = nextPaused;
          returning.push({ payer: row.payer });
        }
        return { rows: returning };
      }
      if (normalized.startsWith('SELECT operator_paused FROM treasury_funding_scopes WHERE network = $1 AND payer = $2 FOR UPDATE')) {
        const scope = scopes.get(`${String(params[0])}:${String(params[1])}`);
        return { rows: scope ? [{ operator_paused: scope.operator_paused }] : [] };
      }
      if (normalized.startsWith('SELECT network, payer, operator_paused FROM treasury_funding_scopes ORDER BY')) {
        return { rows: [...scopes.values()].map((row) => ({ ...row })) };
      }
      if (normalized.startsWith('SELECT network, payer, asset, confirmed_balance::text')) {
        return { rows: [...budgets.values()].map((row) => ({ ...row })) };
      }
      if (normalized.startsWith('SELECT network, payer, asset, fee_asset, status,')) {
        return { rows: [] };
      }
      if (normalized.startsWith('SELECT asset, confirmed_balance::text, fee_reserve::text, per_action_limit::text, daily_limit::text FROM treasury_asset_budgets WHERE network = $1 AND payer = $2 AND asset = $3')) {
        const row = budgets.get(`${String(params[0])}:${String(params[1])}:${String(params[2])}`);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (normalized.startsWith('UPDATE treasury_asset_budgets SET fee_reserve = $4::numeric')) {
        const key = `${String(params[0])}:${String(params[1])}:${String(params[2])}`;
        const row = budgets.get(key);
        if (!row) return { rows: [] };
        row.fee_reserve = String(params[3]);
        row.per_action_limit = String(params[4]);
        row.daily_limit = String(params[5]);
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in test client: ${normalized}`);
    },
  };

  return {
    ...executor,
    async withTransaction(fn) {
      return fn(executor);
    },
  };
}

test('owner trader control routes, upgraded /llms.txt, and X-attached manual notes enforce auth and invariants', async () => {
  const manifest = parseHederaDeploymentManifest(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')));
  const pool = createFakePool();
  const worker = createKantoraWorker({
    pool,
    manifest,
    pollIntervalMs: 60_000,
    operatorPaused: false,
  });
  await worker.runCycle();

  const treasuryStore = new PostgresTreasuryStore(createInMemoryTreasurySqlClient());
  const trustedSources = new InMemoryTrustedSourceStore();
  const ingestionStore = new InMemoryDurableIngestionStore();
  const xSource = await trustedSources.addXProfileSource(
    {
      dataSource: 'live',
      xUserId: '25073877',
      handle: 'realDonaldTrump',
      displayName: 'Donald J. Trump',
      now: '2026-12-06T00:00:00Z',
    },
    { role: 'owner', actorId: 'test-setup' },
  );

  const ownerSessions = createOwnerSessions('test-owner-password');
  const getOwnerTraderStatus = async () => ({
    paused: worker.isPaused(),
    workerRunning: worker.getSnapshot().running,
    venues: [
      {
        venue: 'saucerswap-v2',
        network: 'hedera-testnet',
        configured: true,
        payer: '0.0.11754702',
      },
      {
        venue: 'uniswap-v4',
        network: 'ethereum-sepolia',
        configured: true,
        payer: '0xDfC925B3d2f5Cc71896351B5442CD98c633bAdbf',
        hookAddress: '0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080',
      },
    ],
    agents: [],
    scopes: await treasuryStore.listScopesWithBudgets(new Date('2026-12-06T01:00:00Z')),
  });

  const server = createKantoraHttpServer({
    pool,
    worker,
    manifest,
    stagingUrl: 'https://kantora.kapustazh.dev',
    trustedSources,
    ingestionStore,
    resolveOwner: ownerSessions.resolve,
    sourceRoutes: createResearchHttpHandler({
      ingestionStore,
      trustedSources,
      liveSourcesOnly: true,
      ownerSessions,
      resolveAuthContext: ownerSessions.resolve,
      getOwnerTraderStatus,
      updateOwnerLoopSchedule: (name, schedule) => worker.updateLoopSchedule(name, schedule),
      setOwnerTraderPaused: async (nextPaused) => {
        worker.setPaused(nextPaused);
        await treasuryStore.setAllPaused(nextPaused);
        return getOwnerTraderStatus();
      },
      updateOwnerTraderLimits: async (body) => {
        const network = typeof body.network === 'string' ? body.network.trim() : '';
        const payer = typeof body.payer === 'string' ? body.payer.trim() : '';
        const asset = typeof body.asset === 'string' ? body.asset.trim() : '';
        if (!network || !payer || !asset) {
          throw new TypeError('network, payer, and asset are required');
        }
        const parseUint = (val, name) => {
          if (val === undefined) return undefined;
          if (typeof val !== 'string' || !/^\d{1,78}$/.test(val)) {
            throw new TypeError(`${name} must be a non-negative integer string`);
          }
          return BigInt(val);
        };
        const budget = await treasuryStore.updateBudgetLimits(
          { network, payer },
          asset,
          {
            perActionLimit: parseUint(body.perActionLimitBaseUnits, 'perActionLimitBaseUnits'),
            dailyLimit: parseUint(body.dailyLimitBaseUnits, 'dailyLimitBaseUnits'),
            feeReserve: parseUint(body.feeReserveBaseUnits, 'feeReserveBaseUnits'),
          },
          new Date('2026-12-06T01:00:00Z'),
        );
        if (!budget) return undefined;
        return { budget, scopes: await treasuryStore.listScopesWithBudgets(new Date('2026-12-06T01:00:00Z')) };
      },
      importManualRecord: (body, auth) =>
        handleManualImport(body, auth, {
          trustedSources,
          ingestionStore,
          publicBaseUrl: 'https://kantora.kapustazh.dev',
        }),
    }),
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${String(address.port)}`;

  try {
    // 1. Unauthenticated callers must get HTTP 403 on all /owner/trader endpoints
    const anonGet = await globalThis.fetch(`${baseUrl}/api/owner/trader`);
    assert.equal(anonGet.status, 403);
    const anonPause = await globalThis.fetch(`${baseUrl}/api/owner/trader/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kantora-admin': '1' },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(anonPause.status, 403);
    const anonLimits = await globalThis.fetch(`${baseUrl}/api/owner/trader/limits`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-kantora-admin': '1' },
      body: JSON.stringify({
        network: 'hedera-testnet',
        payer: '0.0.11754702',
        asset: '0.0.429274',
        perActionLimitBaseUnits: '25000',
      }),
    });
    assert.equal(anonLimits.status, 403);

    // 2. Owner sign-in + pause/resume + limits update + invariant validation
    const ownerHeaders = await signInAdmin(baseUrl, 'test-owner-password');
    const startsAt = '2026-12-07T08:30:00.000Z';
    const editSchedule = (headers, intervalMs) => globalThis.fetch(`${baseUrl}/api/owner/loops`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-kantora-admin': '1', ...headers },
      body: JSON.stringify({ name: 'trader', intervalMs, startsAt }),
    });
    assert.equal((await editSchedule({}, 45_000)).status, 403);
    assert.equal((await editSchedule(ownerHeaders, 0)).status, 400);
    const scheduleRes = await editSchedule(ownerHeaders, 45_000);
    assert.equal(scheduleRes.status, 200);
    assert.deepEqual(await scheduleRes.json(), { name: 'trader', schedule: { intervalMs: 45_000, startsAt, nextRunAt: null } });
    const ownerHealth = await (await globalThis.fetch(`${baseUrl}/api/health`, { headers: ownerHeaders })).json();
    assert.equal(ownerHealth.worker.loops.trader.intervalMs, 45_000);
    assert.equal(ownerHealth.worker.loops.research.intervalMs, 60_000);
    const guestHealth = await (await globalThis.fetch(`${baseUrl}/api/health`)).json();
    assert.equal(guestHealth.worker.loops, undefined);

    const ownerStatusRes = await globalThis.fetch(`${baseUrl}/api/owner/trader`, {
      headers: { cookie: ownerHeaders.cookie },
    });
    assert.equal(ownerStatusRes.status, 200);
    const ownerStatus = await ownerStatusRes.json();
    assert.equal(ownerStatus.paused, false);
    assert.equal(ownerStatus.scopes[0].budgets[0].perActionLimitBaseUnits, '50000');

    const pauseRes = await globalThis.fetch(`${baseUrl}/api/owner/trader/pause`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pauseRes.status, 200);
    const pausedBody = await pauseRes.json();
    assert.equal(pausedBody.paused, true);
    assert.equal(worker.isPaused(), true);
    assert.equal(await treasuryStore.anyScopePaused(), true);

    const badLimitRes = await globalThis.fetch(`${baseUrl}/api/owner/trader/limits`, {
      method: 'PATCH',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        network: 'hedera-testnet',
        payer: '0.0.11754702',
        asset: '0.0.429274',
        perActionLimitBaseUnits: '200000',
        dailyLimitBaseUnits: '100000',
      }),
    });
    assert.equal(badLimitRes.status, 400);

    const goodLimitRes = await globalThis.fetch(`${baseUrl}/api/owner/trader/limits`, {
      method: 'PATCH',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        network: 'hedera-testnet',
        payer: '0.0.11754702',
        asset: '0.0.429274',
        perActionLimitBaseUnits: '60000',
        dailyLimitBaseUnits: '120000',
        feeReserveBaseUnits: '15000',
      }),
    });
    assert.equal(goodLimitRes.status, 200);
    const goodLimitBody = await goodLimitRes.json();
    assert.equal(goodLimitBody.budget.perActionLimitBaseUnits, '60000');
    assert.equal(goodLimitBody.budget.dailyLimitBaseUnits, '120000');
    assert.equal(goodLimitBody.budget.feeReserveBaseUnits, '15000');

    // 3. Upgraded /llms.txt check (zero sensitive terms + ENSv2 + KantoraTreasuryGateHook + x402)
    const llmsRes = await globalThis.fetch(`${baseUrl}/llms.txt`);
    assert.equal(llmsRes.status, 200);
    const llmsText = await llmsRes.text();
    assert(!/private|secret|password|DATABASE_URL/i.test(llmsText));
    assert(llmsText.includes('KantoraTreasuryGateHook'));
    assert(llmsText.includes('0x6E7Cbc10a097f05F10FD63b4B618Dd2e852Ec080'));
    assert(llmsText.includes('research.kantora.eth'));
    assert(llmsText.includes('trader.kantora.eth'));
    assert(llmsText.includes('treasury.kantora.eth'));
    assert(llmsText.includes('PAYMENT-REQUIRED'));
    assert(llmsText.includes('PAYMENT-SIGNATURE'));
    assert(llmsText.includes('POST https://kantora.kapustazh.dev/research/signals'));

    // 4. Manual unverified_text import attached to watched X source + 404 on missing sourceId
    const missingSourceRes = await globalThis.fetch(`${baseUrl}/api/sources/import`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'unverified_text',
        text: 'Manual note for unknown source',
        sourceId: 'src:x:live:999999999',
      }),
    });
    assert.equal(missingSourceRes.status, 404);

    const attachedNoteRes = await globalThis.fetch(`${baseUrl}/api/sources/import`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'unverified_text',
        text: 'Whale liquidity briefing test post for @realDonaldTrump',
        assetSymbol: 'ETH',
        sourceId: xSource.id,
      }),
    });
    assert.equal(attachedNoteRes.status, 201);
    const attachedBody = await attachedNoteRes.json();
    assert.equal(attachedBody.event.sourceId, xSource.id);
    assert.equal(attachedBody.event.evidence.url, 'https://kantora.kapustazh.dev/#/activity');
    const storedNoteRes = await globalThis.fetch(
      `${baseUrl}/api/events/${encodeURIComponent(attachedBody.event.id)}`,
      {headers: ownerHeaders},
    );
    assert.equal(storedNoteRes.status, 200);
    assert.equal((await storedNoteRes.json()).event.postUrl, undefined);
  } finally {
    worker.stop();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

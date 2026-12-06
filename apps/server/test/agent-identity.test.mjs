/* global fetch */
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifestFromPath } from '../src/config.mts';
import { createKantoraHttpServer } from '../src/http.mts';
import {
  createAgentDirectory,
  loadAgentIdentityDirectoryFromPath,
} from '../src/identity/agent-directory.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..');
const REGISTERED_TRADER_UAID = 'uaid:aid:TraderRegistration;uid=trader.kantora.eth';

function makeDeps(onchainReader) {
  const manifest = loadManifestFromPath(
    resolve(REPO_ROOT, 'deployments/hedera-testnet.manifest.json'),
  );
  const directoryConfig = loadAgentIdentityDirectoryFromPath(
    resolve(REPO_ROOT, 'deployments/agent-identities.json'),
  );
  const agentDirectory = createAgentDirectory({
    directory: {
      ...directoryConfig,
      agents: directoryConfig.agents.map((entry) => entry.subnameLabel === 'trader'
        ? { ...entry, hcs14RegisteredUaid: REGISTERED_TRADER_UAID, hcs14TopicId: '0.0.555333', hcs14SequenceNumber: '12' }
        : entry),
    },
    manifest,
    stagingUrl: 'https://kantora.ikodo.dev',
    hcsTopicId: '0.0.555111',
    hcs14TopicIdOverride: '0.0.555222',
    hcs14SequenceOverride: '7',
    onchainReader,
    now: () => new Date('2026-12-05T08:00:00Z'),
  });
  const fakePool = {
    async query(sql) {
      if (String(sql).includes('schema_migrations')) {
        return { rows: [{ count: '7' }] };
      }
      return { rows: [{ ok: 1 }] };
    },
  };
  const fakeWorker = {
    start() {},
    stop() {},
    async runCycle() {},
    getSnapshot() {
      return {
        running: true,
        paused: false,
        pollIntervalMs: 60_000,
        cycleCount: 1,
        lastCycleStartedAt: '2026-12-05T08:00:00.000Z',
        lastSuccessfulCycleAt: '2026-12-05T08:00:00.000Z',
        lastError: null,
        modules: {},
      };
    },
  };
  return { manifest, agentDirectory, fakePool, fakeWorker };
}

test('GET /agents and GET /agents/{ensName} handle resolved, on-chain, missing, expired, and invalid names', async () => {
  const onchainReader = {
    async lookup(ensName) {
      if (ensName === 'trader.kantora.eth') {
        return {
          found: true,
          resolverAddress: '0x8fade66b79cc9f707ab26799354482eb93a5b7dd',
          ownerAddress: '0x1111111111111111111111111111111111111111',
          resolvedEvmAddress: '0xdfc925b3d2f5cc71896351b5442cd98c633badbf',
          resolvedSepoliaEvmAddress: '0xdfc925b3d2f5cc71896351b5442cd98c633badbf',
          resolvedHederaEvmAddress: '0x0000000000000000000000000000000000b35cce',
          texts: {
            url: 'https://kantora.ikodo.dev',
            'kantora.role': 'trader',
            'kantora.hcs14': REGISTERED_TRADER_UAID,
            'kantora.hedera.account': '0.0.11754702',
            'kantora.payment': JSON.stringify({
              protocol: 'x402', network: 'hedera:testnet', asset: '0.0.123', priceBaseUnits: '42',
            }),
            'kantora.capabilities': 'uniswap-v4-reference-quote,saucerswap-v2-execution',
          },
        };
      }
      return {
        found: false,
        resolverAddress: null,
        ownerAddress: null,
        resolvedEvmAddress: null,
        texts: {},
      };
    },
  };

  const { manifest, agentDirectory, fakePool, fakeWorker } = makeDeps(onchainReader);
  const server = createKantoraHttpServer({
    pool: fakePool,
    worker: fakeWorker,
    manifest,
    stagingUrl: 'https://kantora.ikodo.dev',
    agentDirectory,
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${String(address.port)}`;

  try {
    const listRes = await fetch(`${baseUrl}/agents`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.rootDomain, 'kantora.eth');
    assert.equal(listBody.agents.length, 4);
    assert.equal(
      listBody.agents.some((a) => a.ensName === 'expired.kantora.eth'),
      false,
    );

    const onchainRes = await fetch(`${baseUrl}/agents/trader.kantora.eth`);
    assert.equal(onchainRes.status, 200);
    const onchainBody = await onchainRes.json();
    assert.equal(onchainBody.resolutionSource, 'sepolia_ens_onchain');
    assert.equal(onchainBody.bindings.accountId, '0.0.11754702');
    assert.equal(onchainBody.bindings.verified, true);
    assert.equal(onchainBody.paymentPreferences.asset, '0.0.123');
    assert.equal(onchainBody.paymentPreferences.priceBaseUnits, '42');
    assert.equal(onchainBody.bindings.evmAddress, '0x0000000000000000000000000000000000b35cce');
    assert.equal(onchainBody.hcs14.topicId, '0.0.555333');
    assert.equal(onchainBody.hcs14.sequenceNumber, '12');
    assert.equal(onchainBody.hcs14.resolutionStatus, 'published_onchain');

    const fallbackRes = await fetch(`${baseUrl}/agents/research.kantora.eth`);
    assert.equal(fallbackRes.status, 200);
    const fallbackBody = await fallbackRes.json();
    assert.equal(fallbackBody.resolutionSource, 'configured_directory');
    assert.equal(fallbackBody.role, 'research');
    assert.equal(fallbackBody.hcs14.topicId, null);
    assert.equal(fallbackBody.hcs14.resolutionStatus, 'ready_pending_topic');
    assert.equal(fallbackBody.endpoints.researchSignals, 'https://kantora.ikodo.dev/research/signals');

    const missingRes = await fetch(`${baseUrl}/agents/unknown.kantora.eth`);
    assert.equal(missingRes.status, 404);
    const missingBody = await missingRes.json();
    assert.equal(missingBody.status, 'missing');
    assert.equal(missingBody.reason, 'ENS_NAME_NOT_FOUND');

    const expiredRes = await fetch(`${baseUrl}/agents/expired.kantora.eth`);
    assert.equal(expiredRes.status, 410);
    const expiredBody = await expiredRes.json();
    assert.equal(expiredBody.status, 'expired');
    assert.equal(expiredBody.reason, 'ENS_NAME_EXPIRED');

    const invalidRes = await fetch(`${baseUrl}/agents/not-a-domain`);
    assert.equal(invalidRes.status, 400);
    const invalidBody = await invalidRes.json();
    assert.equal(invalidBody.status, 'invalid_name');

    const llmsRes = await fetch(`${baseUrl}/llms.txt`);
    assert.equal(llmsRes.status, 200);
    const llmsText = await llmsRes.text();
    assert.match(llmsText, /GET https:\/\/kantora\.ikodo\.dev\/agents\/\{ensName\}/);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test('GET /agents/{ensName} returns explicit 503 unavailable when Sepolia RPC fails for unconfigured name', async () => {
  const failingReader = {
    async lookup() {
      throw new Error('RPC offline');
    },
  };
  const { manifest, agentDirectory, fakePool, fakeWorker } = makeDeps(failingReader);
  const server = createKantoraHttpServer({
    pool: fakePool,
    worker: fakeWorker,
    manifest,
    stagingUrl: 'https://kantora.ikodo.dev',
    agentDirectory,
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${String(address.port)}`;

  try {
    const res = await fetch(`${baseUrl}/agents/other-external.eth`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.status, 'unavailable');
    assert.equal(body.reason, 'ENS_RPC_UNAVAILABLE');
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

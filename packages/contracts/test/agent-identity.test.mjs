import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_IDENTITY_SCHEMA_VERSION,
  SEPOLIA_CHAIN_ID,
  checkScopedRecordUpdate,
  formatHcs14Uaid,
  normalizeEnsName,
  parseAgentIdentityDirectory,
} from '../src/agent-identity.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..');

test('parses committed deployments/agent-identities.json cleanly', () => {
  const raw = JSON.parse(
    readFileSync(resolve(REPO_ROOT, 'deployments/agent-identities.json'), 'utf8'),
  );
  const directory = parseAgentIdentityDirectory(raw);
  assert.equal(directory.schemaVersion, AGENT_IDENTITY_SCHEMA_VERSION);
  assert.equal(directory.network, 'sepolia');
  assert.equal(directory.chainId, SEPOLIA_CHAIN_ID);
  assert.equal(directory.rootDomain, 'kantora.eth');
  assert.ok(directory.agents.length >= 4);
});

test('normalizeEnsName accepts valid lowercase/mixed ENS names and rejects malformed inputs', () => {
  assert.equal(normalizeEnsName('Research.Kantora.ETH.'), 'research.kantora.eth');
  assert.equal(normalizeEnsName('kantora.eth'), 'kantora.eth');
  assert.equal(normalizeEnsName('invalid'), null);
  assert.equal(normalizeEnsName('bad name.eth'), null);
  assert.equal(normalizeEnsName('../etc/passwd'), null);
  assert.equal(normalizeEnsName(''), null);
});

test('checkScopedRecordUpdate enforces actor, subname, and allowed-key boundaries', () => {
  const delegate = '0x1111111111111111111111111111111111111111';
  const stranger = '0x2222222222222222222222222222222222222222';

  const ok = checkScopedRecordUpdate({
    targetEnsName: 'research.kantora.eth',
    actorAddress: delegate.toUpperCase().replace('0X', '0x'),
    delegatedEnsName: 'research.kantora.eth',
    delegatedUpdaterAddress: delegate,
    allowedKeys: ['url', 'kantora.payment'],
    requestedKey: 'kantora.payment',
  });
  assert.deepEqual(ok, { allowed: true });

  const wrongActor = checkScopedRecordUpdate({
    targetEnsName: 'research.kantora.eth',
    actorAddress: stranger,
    delegatedEnsName: 'research.kantora.eth',
    delegatedUpdaterAddress: delegate,
    allowedKeys: ['url'],
    requestedKey: 'url',
  });
  assert.equal(wrongActor.allowed, false);
  assert.equal(wrongActor.reason, 'UNAUTHORIZED_ACTOR');

  const wrongSubname = checkScopedRecordUpdate({
    targetEnsName: 'treasury.kantora.eth',
    actorAddress: delegate,
    delegatedEnsName: 'research.kantora.eth',
    delegatedUpdaterAddress: delegate,
    allowedKeys: ['url'],
    requestedKey: 'url',
  });
  assert.equal(wrongSubname.allowed, false);
  assert.equal(wrongSubname.reason, 'SUBNAME_SCOPE_MISMATCH');

  const forbiddenKey = checkScopedRecordUpdate({
    targetEnsName: 'research.kantora.eth',
    actorAddress: delegate,
    delegatedEnsName: 'research.kantora.eth',
    delegatedUpdaterAddress: delegate,
    allowedKeys: ['url'],
    requestedKey: 'owner',
  });
  assert.equal(forbiddenKey.allowed, false);
  assert.equal(forbiddenKey.reason, 'KEY_NOT_DELEGATED');
});

test('formatHcs14Uaid builds deterministic Hedera testnet UAIDs', () => {
  const uaid = formatHcs14Uaid({
    role: 'research',
    rootDomain: 'kantora.eth',
  });
  assert.equal(
    uaid,
    'uaid:aid:4x8y7A9P2s8JQ4XwSWPz4fPz3wbJNTv7pFQ4HHGHLw4sAYqjR8J5UcfDazQ4gEWZwu;uid=research.kantora.eth;registry=hedera-hcs14;proto=rest;nativeId=https://kantora.ikodo.dev/agents/research.kantora.eth',
  );
});

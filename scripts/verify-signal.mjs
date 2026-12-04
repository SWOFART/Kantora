import { readFile } from 'node:fs/promises';
import { argv, exit, stderr, stdout } from 'node:process';

import {
  fixtureTamperedSignedSignal,
  fixtureValidSignedSignal,
  fixtureVerificationKeyRing,
} from '../packages/contracts/fixtures/signed-signals.mts';
import { verifySignedResearchSignal } from '../packages/contracts/src/signed-signals.mts';

function readArg(flag) {
  const index = argv.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  return argv[index + 1];
}

async function loadJsonSource(location) {
  if (location.startsWith('http://') || location.startsWith('https://')) {
    const response = await globalThis.fetch(location, {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${String(response.status)} loading ${location}`);
    }
    return response.json();
  }
  const text = await readFile(location, 'utf8');
  return JSON.parse(text);
}

const useFixture = argv.includes('--fixture');
const useTampered = argv.includes('--tampered');
const signalArg = readArg('--signal');
const keysArg = readArg('--keys');
const nowArg = readArg('--now');

if (!useFixture && !useTampered && (!signalArg || !keysArg)) {
  stderr.write(
    [
      'Verify a Kantora kantora.signal.v1 Ed25519 signed Research signal.',
      'Usage:',
      '  node scripts/verify-signal.mjs --fixture',
      '  node scripts/verify-signal.mjs --tampered',
      '  node scripts/verify-signal.mjs --signal <file-or-url> --keys <file-or-url> [--now <iso-utc>]',
      '',
    ].join('\n'),
  );
  exit(1);
}

try {
  let signal;
  let keys;
  let now = nowArg;

  if (useFixture || useTampered) {
    signal = useTampered ? fixtureTamperedSignedSignal : fixtureValidSignedSignal;
    keys = fixtureVerificationKeyRing;
    now = now ?? '2026-12-01T10:05:00Z';
  } else {
    signal = await loadJsonSource(signalArg);
    const loadedKeys = await loadJsonSource(keysArg);
    keys = Array.isArray(loadedKeys)
      ? loadedKeys
      : Array.isArray(loadedKeys?.keys)
        ? loadedKeys.keys
        : loadedKeys?.key ?? loadedKeys;
  }

  const result = await verifySignedResearchSignal(signal, keys, now ? { now } : {});
  stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.valid) {
    exit(2);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : 'Signal verification failed';
  stderr.write(`${message}\n`);
  exit(1);
}

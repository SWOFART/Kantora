import { spawnSync } from 'node:child_process';
import process, { argv, execPath } from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { normalizeHederaMirrorTxId } from '../apps/server/src/ingestion/live-fetchers.mts';
import { TRADER_API_VERSION } from '../packages/contracts/src/event-decision-reads.mts';

const repo = fileURLToPath(new URL('../', import.meta.url));

function command(program, args) {
  const result = spawnSync(program, args, { cwd: repo, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

async function read(base, path) {
  const url = new URL(path, base);
  const response = await globalThis.fetch(url, { signal: globalThis.AbortSignal.timeout(10_000), redirect: 'error' });
  if (!response.ok) throw new Error(`${url.pathname} returned HTTP ${String(response.status)}`);
  return { body: await response.json(), version: response.headers.get('x-kantora-trader-version') };
}

async function check(name, run) {
  try {
    return { name, passed: true, detail: await run() };
  } catch (error) {
    return { name, passed: false, detail: error.message };
  }
}

function requireCheck(ok, message) {
  if (!ok) throw new Error(message);
}

function hederaTransaction(id) {
  const normalized = normalizeHederaMirrorTxId(id);
  requireCheck(/^\d+\.\d+\.\d+-\d+-\d{9}$/.test(normalized), 'Expected a Hedera transaction ID');
  return normalized;
}

function hashScanTransaction(transactionId) {
  return `https://hashscan.io/testnet/transaction/${transactionId}`;
}

const args = argv.slice(2);
const workspace = command('git', ['rev-parse', 'HEAD']).stdout.trim();
const checks = [];
let mode;
if (args.length === 0 || (args.length === 1 && args[0] === '--fixture')) {
  mode = 'fixture';
  checks.push(await check('Trader fixture suite', () => {
    const suite = command(execPath, ['--test',
      'apps/server/test/paid-research-trader.test.mjs',
      'apps/server/test/treasury-reservations.test.mjs',
      'apps/server/test/trader-runtime.test.mjs',
    ]);
    requireCheck(suite.status === 0, suite.stdout + suite.stderr);
    return suite.stdout.split(/\r?\n/).filter((line) => /tests|pass|fail/i.test(line)).slice(-6);
  }));
} else if (args.length === 4 && args[0] === '--live') {
  mode = 'live';
  const [, base, executedId, skippedId] = args;
  requireCheck(new URL(base).protocol === 'https:', 'Live acceptance requires HTTPS');
  requireCheck(executedId !== skippedId, 'Executed and skipped decisions need distinct IDs');
  checks.push(await check('Hedera testnet deployment', async () => {
    const { body } = await read(base, '/health');
    requireCheck(body.network?.chainId === 296 && body.network.accountsProvisioned, 'Hedera testnet roles are not provisioned');
    requireCheck(body.database?.connected && body.database.appliedMigrations >= 7, 'Staging database or migrations are not ready');
    return { chainId: body.network.chainId, migrationCount: body.database.appliedMigrations, workerCycle: body.worker?.lastSuccessfulCycleAt };
  }));
  for (const [id, expected] of [[executedId, 'CONFIRMED'], [skippedId, 'SKIPPED']]) {
    checks.push(await check(`Live decision ${expected}`, async () => {
      const { body, version } = await read(base, '/decisions/' + encodeURIComponent(id));
      const { decision, evidence } = body;
      requireCheck(version === TRADER_API_VERSION, 'Unknown Trader API version');
      requireCheck(decision?.id === id && decision.dataSource === 'live' && decision.status === expected, 'Unexpected decision');
      requireCheck(evidence?.source?.url && evidence.source.eventId === decision.eventId && evidence.baseline?.action,
        'Missing primary source or baseline');
      requireCheck(/^\d+\.\d+\.\d+$/.test(evidence.hcs?.topicId ?? '')
        && /^[1-9]\d*$/.test(evidence.hcs?.sequence ?? '') && /^[a-f0-9]{64}$/i.test(evidence.hcs?.digest ?? '')
        && evidence.hcs?.transactionId, 'Missing HCS reference');
      const links = {
        decision: new URL('/decisions/' + encodeURIComponent(id), base).href,
        source: evidence.source.url,
        hcsTopic: `https://hashscan.io/testnet/topic/${evidence.hcs.topicId}`,
        hcsTransaction: hashScanTransaction(hederaTransaction(evidence.hcs.transactionId)),
      };
      if (expected === 'CONFIRMED') {
        requireCheck(decision.action === 'EXECUTE' || decision.action === 'RESIZE', 'Unexpected executed action');
        requireCheck(evidence.finalQuotes?.reference && evidence.finalQuotes?.saucerSwap, 'Missing comparison quotes');
        requireCheck(evidence.publicationPermission === true && evidence.signal && evidence.researchPayment?.status === 'SETTLED',
          'Missing authorized signed signal or settled research payment');
        requireCheck(evidence.researchPayment.txId && evidence.swapReceipt?.transactionId, 'Missing payment or swap receipt');
        const paymentId = hederaTransaction(evidence.researchPayment.txId);
        const swapId = hederaTransaction(evidence.swapReceipt.transactionId);
        requireCheck(paymentId !== swapId, 'Research and swap require distinct receipts');
        requireCheck(/^[1-9]\d*$/.test(evidence.swapReceipt.actualOutBaseUnits), 'Missing actual swap output');
        return {
          id, status: expected, action: decision.action, actualOutBaseUnits: evidence.swapReceipt.actualOutBaseUnits,
          links: { ...links, researchPayment: hashScanTransaction(paymentId), swap: hashScanTransaction(swapId) },
        };
      }
      requireCheck(decision.action === 'SKIP' && decision.reason?.code, 'Missing skip reason');
      return { id, status: expected, action: decision.action, reason: decision.reason.code, links };
    }));
  }
} else {
  throw new Error('Use --fixture or --live <staging-url> <executed-id> <skipped-id>');
}
process.stdout.write(JSON.stringify({ mode, workspace, checkedAt: new Date().toISOString(), checks }, null, 2) + '\n');
if (checks.some((result) => !result.passed)) process.exitCode = 1;

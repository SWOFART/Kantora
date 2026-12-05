import assert from 'node:assert/strict';
import test from 'node:test';
import { AbiCoder, Interface } from 'ethers';
import { fixtureDirectXTokenPost, fixtureVerifiedAnnouncement } from '../../../packages/contracts/fixtures/events.mts';
import { fixturePaymentReceipt, fixtureValidSignedSignal } from '../../../packages/contracts/fixtures/signed-signals.mts';
import { decisionDigest } from '../src/hedera/decision-attestations.mts';
import { checkXPurchase, parseXPurchasePolicy } from '../src/trader/direct-x.mts';
import { createLiveQuoteProvider, uniswapPoolId } from '../src/trader/live-quotes.mts';
import { projectDecisionEvidence } from '../src/trader/decision-evidence.mts';

const address = (n) => '0x' + n.toString(16).padStart(40, '0');
const coder = AbiCoder.defaultAbiCoder();
const result = (value) => globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: value });
const zero = address(0);

test('live quote adapters keep the exact pool, direction and block on both chains', async () => {
  const pool = { currency0: address(1), currency1: address(2), fee: 3000, tickSpacing: 60, hooks: zero, hookData: '0x' };
  const reference = {
    network: 'sepolia', chainId: 11155111, poolId: uniswapPoolId(pool),
    input: { address: pool.currency0, decimals: 18 }, output: { address: pool.currency1, decimals: 6 },
  };
  const saucerSwap = {
    network: 'hedera-testnet', chainId: 296, poolId: address(41),
    input: { address: address(3), decimals: 8 }, output: { address: address(4), decimals: 6 },
  };
  const v4Interface = new Interface([
    'function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params)',
  ]);
  const calls = [];
  const provider = createLiveQuoteProvider({
    market: { direction: 'BUY', reference, saucerSwap },
    reference: { rpcUrl: 'https://reference.example.test', quoter: address(20), pool },
    execution: {
      rpcUrl: 'https://execution.example.test', quoter: address(30), router: address(31), feePips: 500,
      expectedFeeBaseUnits: '25',
    },
  }, async (url, request) => {
    const { method, params } = JSON.parse(request.body);
    const isReference = url.includes('reference');
    const block = isReference ? '0x11' : '0x22';
    calls.push({ method, params, isReference });
    if (method === 'eth_chainId') return result(isReference ? '0xaa36a7' : '0x128');
    if (method === 'eth_getBlockByNumber') return result({ number: block, timestamp: '0x69323e00' });
    assert.equal(method, 'eth_call');
    const [{ to, data }, tag] = params;
    assert.equal(tag, block);
    if (isReference) {
      assert.equal(to, address(20));
      const [[key, zeroForOne, amount, hookData]] = v4Interface.decodeFunctionData('quoteExactInputSingle', data);
      assert.equal(key.currency0, pool.currency0);
      assert.equal(zeroForOne, true);
      assert.equal(amount, 1_000_000_000_000_000_000n);
      assert.equal(hookData, '0x');
      return result(coder.encode(['uint256', 'uint256'], [999999n, 84000n]));
    }
    if (data === '0xc45a0155') return result(coder.encode(['address'], [address(32)]));
    if (data.startsWith('0x1698ee82')) return result(coder.encode(['address'], [saucerSwap.poolId]));
    assert.equal(to, address(30));
    return result(coder.encode(['uint256', 'uint160', 'uint32', 'uint256'], [987654n, 0, 0, 91115n]));
  });
  const [uniswap, saucer] = await Promise.all([
    provider.quote('uniswap-v4', reference, '1000000000000000000'),
    provider.quote('saucerswap', saucerSwap, '100000000'),
  ]);
  assert.equal(uniswap.blockNumber, '0x11');
  assert.equal(uniswap.amountOutBaseUnits, '999999');
  assert.equal(saucer.blockNumber, '0x22');
  assert.equal(saucer.poolFeePips, 500);
  assert.deepEqual(saucer.fee, { asset: 'HBAR', amountBaseUnits: '25' });
  const before = calls.length;
  await assert.rejects(() => provider.quote('saucerswap', { ...saucerSwap, poolId: address(90) }, '1'), /unconfigured/);
  assert.equal(calls.length, before);
});

test('direct buying combines author opt-in, window, count, cooldown and monetary cap', () => {
  const post = { ...fixtureDirectXTokenPost, dataSource: 'live', publishedAt: '2026-12-01T10:00:00Z' };
  const policy = {
    author_id: post.authorId, version: 1, enabled_since: '2026-12-01T09:00:00Z',
    ...parseXPurchasePolicy({
      enabled: true, startAt: '2026-12-01T10:00:00Z', endAt: '2026-12-01T10:05:00Z',
      cooldownSeconds: 30, purchaseCount: 2, cap: { asset: '0.0.900001', amountBaseUnits: '100', scope: 'total' },
    }),
  };
  const check = (authorization, usage, amount, now) =>
    checkXPurchase(authorization, post, usage, amount, '0.0.900001', address(1), new Date(now));
  assert.equal(check(undefined, [], 40n, '2026-12-01T10:00:00Z'), 'X_PERMISSION_REQUIRED');
  assert.equal(check({ ...policy, author_id: '999' }, [], 40n, '2026-12-01T10:00:00Z'), 'X_PERMISSION_REQUIRED');
  assert.equal(check(policy, [], 40n, '2026-12-01T10:00:00Z'), undefined);
  assert.equal(check(policy, [], 40n, '2026-12-01T10:05:00Z'), 'X_WINDOW_CLOSED');
  const confirmation = {
    status: 'confirmed', confirmed_at: '2026-12-01T10:00:15Z',
    intent: { quote: { amountInBaseUnits: '60', route: { input: { address: address(1) } } } },
  };
  assert.equal(check(policy, [confirmation], 40n, '2026-12-01T10:00:44Z'), 'X_COOLDOWN_ACTIVE');
  assert.equal(check(policy, [confirmation], 40n, '2026-12-01T10:00:45Z'), undefined);
  assert.equal(check(policy, [confirmation], 41n, '2026-12-01T10:00:45Z'), 'X_MONETARY_CAP_EXCEEDED');
  assert.equal(check(policy, [confirmation, confirmation], 1n, '2026-12-01T10:01:00Z'), 'X_PURCHASE_COUNT_EXHAUSTED');
});

test('HCS digest binds the result while the public evidence enforces research permission', async () => {
  const record = {
    decision: { id: 'fixture-skip', eventId: fixtureVerifiedAnnouncement.id, dataSource: 'fixture' },
    baseline: {
      event: fixtureVerifiedAnnouncement, ruleVersion: 'paid-research-v1', action: 'SKIP',
      reason: 'PAID_RESEARCH_REQUIRED', amountInBaseUnits: '10', input: { secret: 'private' },
    },
    phase: 'COMPLETE', result: { action: 'SKIP', reason: 'STALE_QUOTE' }, researchReceipt: fixturePaymentReceipt,
    researchPublication: { permitted: false, verifiedSignal: fixtureValidSignedSignal },
  };
  const evidence = projectDecisionEvidence(record);
  assert.equal(evidence.researchPayment, undefined);
  assert.equal(evidence.signal, undefined);
  assert.equal(JSON.stringify(evidence).includes('private'), false);
  assert.equal(await decisionDigest(record), await decisionDigest({ ...record, baseline: { ...record.baseline, input: {} } }));
  assert.notEqual(await decisionDigest(record), await decisionDigest({ ...record, result: { action: 'SKIP', reason: 'SIGNAL_EXPIRED' } }));
  const publicRecord = { ...record, researchPublication: { ...record.researchPublication, permitted: true } };
  assert.equal(projectDecisionEvidence(publicRecord).signal.payload.signalId, fixtureValidSignedSignal.payload.signalId);
  assert.equal(projectDecisionEvidence(publicRecord).researchPayment.txId, fixturePaymentReceipt.txId);
});

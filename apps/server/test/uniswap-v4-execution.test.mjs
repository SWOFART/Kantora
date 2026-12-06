import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { AbiCoder, Interface, Transaction, Wallet, ZeroAddress, keccak256 } from 'ethers';

import { parseHederaDeploymentManifest } from '../../../packages/contracts/src/deployment-manifest.mts';
import { buildProviderDeduplicationKey } from '../../../packages/contracts/src/events.mts';
import { signResearchSignal } from '../../../packages/contracts/src/signed-signals.mts';
import { fixturePaymentReceipt, fixtureSignalVerificationKey } from '../../../packages/contracts/fixtures/signed-signals.mts';
import {
  ALL_HOOK_MASK,
  BEFORE_SWAP_FLAG,
  DETERMINISTIC_CREATE2_DEPLOYER,
  encodeBeforeSwapHookInitCode,
  hashDecisionId,
  mineBeforeSwapHookSalt,
  signTreasurySwapPermit,
  verifyTreasurySwapPermit,
} from '../src/evm/treasury-permit.mts';
import {
  UNIVERSAL_ROUTER_V4_SWAP_COMMAND,
  UNISWAP_V4_DEPLOYMENTS,
  encodeUniswapV4ExactInputSingleCalldata,
  createUniswapV4TraderGateway,
} from '../src/evm/uniswap-v4-gateway.mts';
import { decisionDigest } from '../src/hedera/decision-attestations.mts';
import { InMemoryDurableIngestionStore } from '../src/ingestion/event-store.mts';
import { generateEd25519KeyPair } from '../src/research/signer.mts';
import { createUniswapV4LiveQuoteProvider, uniswapPoolId } from '../src/trader/live-quotes.mts';
import { readMarketQuotes } from '../src/trader/market-quotes.mts';
import { matchesMarketAsset } from '../src/trader/paid-research-checks.mts';
import { runPaidResearchTrade } from '../src/trader/paid-research-trader.mts';
import { inferSettlementVenue, projectDecisionEvidence, summarizeSettlement } from '../src/trader/decision-evidence.mts';
import { parseEvmTradingRuntimeConfig } from '../src/trader/runtime-config.mts';
import { createMultiVenueTradingRuntime } from '../src/trader/runtime.mts';
import { createEvmTestnetBenefitEstimator } from '../src/trader/testnet-benefit.mts';
import { PostgresTreasuryStore } from '../src/persistence/postgres-treasury-store.mts';
import { reserveIntent, reconcileReservation, stageSigning } from '../src/treasury/reservations.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const coder = AbiCoder.defaultAbiCoder();
const ERC20_TRANSFER_TOPIC = keccak256(Buffer.from('Transfer(address,address,uint256)'));

function createInMemoryEvmTreasury(fundingAssets) {
  const pausedRef = { value: false };
  const reservations = new Map();
  const keyStr = (k) => `${k.network}:${k.payer}:${k.operation}:${k.idempotencyKey}`;
  return {
    pausedRef,
    reservations,
    async reserve(intent, now) {
      const k = keyStr(intent);
      const snapshot = {
        network: intent.network,
        payer: intent.payer,
        assets: fundingAssets,
        purchaseSlotLimits: new Map(),
        reservations: Array.from(reservations.values()),
      };
      const result = reserveIntent(snapshot, intent, now);
      if (result.status === 'CREATED') {
        reservations.set(k, result.reservation);
      }
      return result;
    },
    async stage(key, transactionId, operatorPaused) {
      const k = keyStr(key);
      const existing = reservations.get(k);
      if (!existing) return { status: 'NOT_RESERVED' };
      const result = stageSigning(existing, operatorPaused || pausedRef.value, transactionId);
      if (result.status === 'STAGED') {
        reservations.set(k, result.reservation);
      }
      return result;
    },
    async signWhileAllowed(key, transactionId, runtimePaused, sign) {
      if (pausedRef.value || runtimePaused()) return { status: 'PAUSED' };
      const existing = reservations.get(keyStr(key));
      if (!existing || existing.status !== 'PENDING' || existing.transactionId !== transactionId) {
        return { status: 'NOT_PENDING' };
      }
      return { status: 'SIGNED', signed: await sign({}) };
    },
    async reconcile(key, outcome) {
      const k = keyStr(key);
      const existing = reservations.get(k);
      const next = reconcileReservation(existing, outcome);
      reservations.set(k, next);
      return next;
    },
    async releaseUnstaged(key, settledAt) {
      const k = keyStr(key);
      const existing = reservations.get(k);
      if (existing && existing.status === 'RESERVED') {
        reservations.set(k, reconcileReservation(existing, {
          status: 'FAILED',
          transactionId: null,
          settledAt,
          actualFee: 0n,
        }));
      }
    },
    async read(key) {
      return reservations.get(keyStr(key));
    },
  };
}

function decisionStore() {
  const records = new Map();
  const clone = (record) => deserialize(serialize(record));
  return {
    records,
    async insertOrGetCandidate(candidate) {
      return { id: candidate.id, eventId: candidate.eventId, dataSource: candidate.dataSource };
    },
    async read(decisionId) {
      return clone(records.get(decisionId));
    },
    async save(phase, next) {
      const prior = records.get(next.decision.id);
      if (prior?.phase !== phase) {
        assert.ok(prior);
        return { saved: false, record: clone(prior) };
      }
      records.set(next.decision.id, clone(next));
      return { saved: true, record: clone(next) };
    },
  };
}

test('KantoraTreasuryGateHook artifact compiles cleanly with exact Uniswap v4 beforeSwap selector', () => {
  const artifact = JSON.parse(
    readFileSync(resolve(ROOT, 'contracts/uniswap-v4/KantoraTreasuryGateHook.artifact.json'), 'utf8'),
  );
  assert.equal(artifact.contractName, 'KantoraTreasuryGateHook');
  assert.equal(artifact.beforeSwapSelector, '0x575e24b4');
  assert.match(artifact.bytecode, /^0x[0-9a-f]+$/i);
  assert.match(artifact.deployedBytecode, /^0x[0-9a-f]+$/i);
  const iface = new Interface(artifact.abi);
  assert.equal(iface.getFunction('beforeSwap').selector, '0x575e24b4');
  assert.ok(iface.getEvent('TreasurySwapAuthorized'));

  const { initCodeHash } = encodeBeforeSwapHookInitCode(artifact.bytecode, {
    poolManager: UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'].poolManager,
    treasurySigner: '0x3a82dE5581725A9C5EB532D19Bd71f9A42502085',
    quoter: UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'].quoter,
  });
  const mined = mineBeforeSwapHookSalt(DETERMINISTIC_CREATE2_DEPLOYER, initCodeHash);
  assert.equal(BigInt(mined.hookAddress) & ALL_HOOK_MASK, BEFORE_SWAP_FLAG);
  assert.ok(mined.iterations > 0);
});

test('Treasury permit signing, verification, and tamper rejections match KantoraTreasuryGateHook constraints', async () => {
  const treasuryWallet = Wallet.createRandom();
  const wrongWallet = Wallet.createRandom();
  const hookAddress = '0x970003Cf639a23F273D7B4194f819751aAdAc080';
  const poolId = '0xdebbea0fd5f9c2eb0e23f3df7ed6053bdf45d830913fc2ea23ac353658fcd427';
  const decisionIdHash = hashDecisionId('decision:live:eth-test:1');
  const expiry = 1_800_000_000n;

  const permit = await signTreasurySwapPermit(treasuryWallet.privateKey, {
    chainId: 11155111,
    hookAddress,
    poolId,
    decisionIdHash,
    zeroForOne: true,
    maxAmountIn: 100_000_000_000_000n,
    expiry,
  });

  const ok = verifyTreasurySwapPermit(permit.hookData, {
    chainId: 11155111,
    hookAddress,
    poolId,
    decisionIdHash,
    zeroForOne: true,
    amountIn: 50_000_000_000_000n,
    treasurySigner: treasuryWallet.address,
    nowSeconds: expiry - 60n,
  });
  assert.equal(ok.valid, true);

  assert.deepEqual(
    verifyTreasurySwapPermit(permit.hookData, {
      chainId: 11155111,
      hookAddress,
      poolId,
      decisionIdHash,
      zeroForOne: true,
      amountIn: 50_000_000_000_000n,
      treasurySigner: wrongWallet.address,
      nowSeconds: expiry - 60n,
    }),
    { valid: false, reason: 'INVALID_TREASURY_SIGNER' },
  );
  assert.deepEqual(
    verifyTreasurySwapPermit(permit.hookData, {
      chainId: 11155111,
      hookAddress,
      poolId,
      decisionIdHash,
      zeroForOne: false,
      amountIn: 50_000_000_000_000n,
      treasurySigner: treasuryWallet.address,
      nowSeconds: expiry - 60n,
    }),
    { valid: false, reason: 'DIRECTION_MISMATCH' },
  );
  assert.deepEqual(
    verifyTreasurySwapPermit(permit.hookData, {
      chainId: 11155111,
      hookAddress,
      poolId,
      decisionIdHash,
      zeroForOne: true,
      amountIn: 100_000_000_000_001n,
      treasurySigner: treasuryWallet.address,
      nowSeconds: expiry - 60n,
    }),
    { valid: false, reason: 'AMOUNT_EXCEEDS_TREASURY_LIMIT' },
  );
  assert.deepEqual(
    verifyTreasurySwapPermit(permit.hookData, {
      chainId: 11155111,
      hookAddress,
      poolId,
      decisionIdHash,
      zeroForOne: true,
      amountIn: 50_000_000_000_000n,
      treasurySigner: treasuryWallet.address,
      nowSeconds: expiry + 1n,
    }),
    { valid: false, reason: 'PERMIT_EXPIRED' },
  );
  assert.deepEqual(
    verifyTreasurySwapPermit(permit.hookData, {
      chainId: 11155111,
      hookAddress,
      poolId,
      decisionIdHash: hashDecisionId('decision:live:other'),
      zeroForOne: true,
      amountIn: 50_000_000_000_000n,
      treasurySigner: treasuryWallet.address,
      nowSeconds: expiry - 60n,
    }),
    { valid: false, reason: 'DECISION_ID_MISMATCH' },
  );
  assert.deepEqual(
    verifyTreasurySwapPermit('0x1234', {
      chainId: 11155111,
      hookAddress,
      poolId,
      zeroForOne: true,
      amountIn: 1n,
      treasurySigner: treasuryWallet.address,
      nowSeconds: expiry - 60n,
    }),
    { valid: false, reason: 'MALFORMED_HOOK_DATA' },
  );
});

test('encodeUniswapV4ExactInputSingleCalldata encodes UniversalRouter V4_SWAP for ETH and ERC-20 swaps', () => {
  const urAbi = new Interface(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
  const usdc = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
  const hook = '0x970003Cf639a23F273D7B4194f819751aAdAc080';
  const calldata = encodeUniswapV4ExactInputSingleCalldata({
    pool: { currency0: ZeroAddress, currency1: usdc, fee: 3000, tickSpacing: 60, hooks: hook },
    zeroForOne: false,
    amountIn: 1_000_000n,
    amountOutMinimum: 20_000_000_000_000n,
    hookData: '0xabcd',
    deadline: 1_800_000_100n,
  });

  const [commands, inputs, deadline] = urAbi.decodeFunctionData('execute', calldata);
  assert.equal(commands, UNIVERSAL_ROUTER_V4_SWAP_COMMAND);
  assert.equal(deadline, 1_800_000_100n);
  const [actions, params] = coder.decode(['bytes', 'bytes[]'], inputs[0]);
  assert.equal(actions, '0x060c0f');
  assert.equal(params.length, 3);
  const [swapParams] = coder.decode(
    ['tuple(tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,bytes hookData)'],
    params[0],
  );
  assert.equal(swapParams.zeroForOne, false);
  assert.equal(swapParams.amountIn, 1_000_000n);
  assert.equal(swapParams.amountOutMinimum, 20_000_000_000_000n);
  assert.equal(swapParams.hookData, '0xabcd');
  assert.equal(swapParams.poolKey.hooks.toLowerCase(), hook.toLowerCase());

  const [settleCur, settleAmt] = coder.decode(['address', 'uint256'], params[1]);
  const [takeCur, takeMin] = coder.decode(['address', 'uint256'], params[2]);
  assert.equal(settleCur.toLowerCase(), usdc);
  assert.equal(settleAmt, 1_000_000n);
  assert.equal(takeCur, ZeroAddress);
  assert.equal(takeMin, 20_000_000_000_000n);
});

test('createUniswapV4LiveQuoteProvider and readMarketQuotes validate Sepolia & Mainnet pools and price guards', async () => {
  const usdc = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
  const hook = '0x970003Cf639a23F273D7B4194f819751aAdAc080';
  const refPool = { currency0: ZeroAddress, currency1: usdc, fee: 3000, tickSpacing: 60, hooks: ZeroAddress, hookData: '0x' };
  const execPool = { currency0: ZeroAddress, currency1: usdc, fee: 3000, tickSpacing: 60, hooks: hook, hookData: '0x' };
  const refRoute = {
    network: 'ethereum-sepolia',
    chainId: 11155111,
    poolId: uniswapPoolId(refPool),
    input: { address: ZeroAddress, decimals: 18 },
    output: { address: usdc, decimals: 6 },
  };
  const execRoute = {
    network: 'ethereum-sepolia',
    chainId: 11155111,
    poolId: uniswapPoolId(execPool),
    input: { address: ZeroAddress, decimals: 18 },
    output: { address: usdc, decimals: 6 },
  };
  const market = {
    direction: 'BUY',
    executionVenue: 'uniswap-v4',
    reference: refRoute,
    saucerSwap: execRoute,
    uniswapExecution: execRoute,
  };

  let execQuoteOut = 2_330_000n;
  let blockTimestampHex = '0x' + Math.floor(Date.parse('2026-12-05T10:00:00Z') / 1000).toString(16);
  const quoter = UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'].quoter;

  const provider = createUniswapV4LiveQuoteProvider({
    market,
    reference: { rpcUrl: 'https://ref.example.test', quoter, pool: refPool },
    execution: { rpcUrl: 'https://exec.example.test', quoter, pool: execPool, expectedGasFeeWei: '2500000000000000' },
  }, async (url, req) => {
    const { method } = JSON.parse(req.body);
    if (method === 'eth_chainId') return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: '0xaa36a7' });
    if (method === 'eth_getBlockByNumber') {
      return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: { number: '0xaa11', timestamp: blockTimestampHex } });
    }
    const amountOut = url.includes('ref') ? 2_340_000n : execQuoteOut;
    return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: coder.encode(['uint256', 'uint256'], [amountOut, 90_000n]) });
  });

  const now = () => new Date('2026-12-05T10:00:10Z');
  const pass = await readMarketQuotes(provider, market, 50_000_000_000_000n, now, 30_000, 200);
  assert.equal(pass.ok, true);
  assert.equal(pass.quotes.execution?.amountOutBaseUnits, '2330000');
  assert.equal(pass.quotes.execution?.fee.asset, 'ETH');
  assert.equal(pass.quotes.execution?.fee.amountBaseUnits, '2500000000000000');

  execQuoteOut = 2_000_000n;
  const shortfall = await readMarketQuotes(provider, market, 50_000_000_000_000n, now, 30_000, 200);
  assert.equal(shortfall.ok, false);
  assert.equal(shortfall.reason, 'REFERENCE_PRICE_LIMIT');

  execQuoteOut = 2_330_000n;
  blockTimestampHex = '0x' + Math.floor(Date.parse('2026-12-05T09:50:00Z') / 1000).toString(16);
  const stale = await readMarketQuotes(provider, market, 50_000_000_000_000n, now, 30_000, 200);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'STALE_QUOTE');
});

test('createUniswapV4TraderGateway confirms Treasury-authorized swaps and fails closed on pause, preflight revert, or cap', async () => {
  const traderWallet = Wallet.createRandom();
  const treasurySigner = Wallet.createRandom();
  const usdc = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
  const hook = '0x970003Cf639a23F273D7B4194f819751aAdAc080';
  const pool = { currency0: ZeroAddress, currency1: usdc, fee: 3000, tickSpacing: 60, hooks: hook, hookData: '0x' };
  const poolId = uniswapPoolId(pool);
  const route = {
    network: 'ethereum-sepolia',
    chainId: 11155111,
    poolId,
    input: { address: ZeroAddress, decimals: 18 },
    output: { address: usdc, decimals: 6 },
  };
  const nowMs = Date.parse('2026-12-05T10:00:00Z');
  const treasury = createInMemoryEvmTreasury(new Map([
    ['ETH', {
      confirmedBalance: 50_000_000_000_000_000n,
      feeReserve: 0n,
      perActionLimit: 10_000_000_000_000_000n,
      dailyLimit: 20_000_000_000_000_000n,
    }],
  ]));

  let simShouldRevert = false;
  let broadcastRawTxs = [];
  let capturedTxHash;

  const gateway = createUniswapV4TraderGateway({
    config: {
      network: 'ethereum-sepolia',
      chainId: 11155111,
      rpcUrl: 'https://sepolia-rpc.example.test',
      explorerTxBaseUrl: 'https://sepolia.etherscan.io/tx',
      payerEvmAddress: traderWallet.address,
      universalRouterAddress: UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'].universalRouter,
      permit2Address: UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'].permit2,
      pool,
      poolId,
      inputAddress: ZeroAddress,
      outputAddress: usdc,
      inputAssetKey: 'ETH',
      maxGasFeeWei: '3000000000000000',
      gasLimit: 300_000,
      receiptPollIntervalMs: 1,
      receiptTimeoutMs: 50,
    },
    privateKey: traderWallet.privateKey,
    treasurySignerPrivateKey: treasurySigner.privateKey,
    treasury,
    paused: () => false,
    now: () => new Date(nowMs),
    fetchImpl: async (_url, req) => {
      const { method, params } = JSON.parse(req.body);
      if (method === 'eth_chainId') return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: '0xaa36a7' });
      if (method === 'eth_getBalance') return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + (50_000_000_000_000_000n).toString(16) });
      if (method === 'eth_getTransactionCount') return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: '0x7' });
      if (method === 'eth_gasPrice') return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: '0x3b9aca00' }); // 1 gwei
      if (method === 'eth_call') {
        if (simShouldRevert) {
          return globalThis.Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'MissingTreasuryPermit()' } });
        }
        const [{ data }] = params;
        const urAbi = new Interface(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
        const [, urInputs] = urAbi.decodeFunctionData('execute', data);
        const [, actionParams] = coder.decode(['bytes', 'bytes[]'], urInputs[0]);
        const [swapParams] = coder.decode(
          ['tuple(tuple(address,address,uint24,int24,address) poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,bytes hookData)'],
          actionParams[0],
        );
        const permitCheck = verifyTreasurySwapPermit(swapParams.hookData, {
          chainId: 11155111,
          hookAddress: hook,
          poolId,
          zeroForOne: true,
          amountIn: 50_000_000_000_000n,
          treasurySigner: treasurySigner.address,
          nowSeconds: BigInt(Math.floor(nowMs / 1000)),
        });
        assert.equal(permitCheck.valid, true);
        return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: '0x' });
      }
      if (method === 'eth_sendRawTransaction') {
        broadcastRawTxs.push(params[0]);
        const decoded = Transaction.from(params[0]);
        assert.equal(decoded.nonce, 7);
        assert.equal(decoded.value, 50_000_000_000_000n);
        assert.ok(decoded.gasLimit * decoded.maxFeePerGas <= 3_000_000_000_000_000n);
        capturedTxHash = decoded.hash;
        return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: capturedTxHash });
      }
      if (method === 'eth_getTransactionReceipt') {
        return globalThis.Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            status: '0x1',
            blockNumber: '0x100',
            gasUsed: '0x30d40', // 200,000
            effectiveGasPrice: '0x3b9aca00', // 1 gwei -> fee 0.0002 ETH
            logs: [{
              address: usdc,
              topics: [
                ERC20_TRANSFER_TOPIC,
                '0x' + UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'].poolManager.toLowerCase().slice(2).padStart(64, '0'),
                '0x' + traderWallet.address.toLowerCase().slice(2).padStart(64, '0'),
              ],
              data: '0x' + (2_330_000n).toString(16).padStart(64, '0'),
            }],
          },
        });
      }
      if (method === 'eth_getBlockByNumber') {
        return globalThis.Response.json({ jsonrpc: '2.0', id: 1, result: { number: '0x100', timestamp: '0x' + Math.floor(nowMs / 1000 + 5).toString(16) } });
      }
      throw new Error(`Unexpected RPC method ${method}`);
    },
  });

  const makeIntent = (decisionId, amount = '50000000000000') => ({
    decisionId,
    transactionId: gateway.allocateTransactionId(decisionId),
    quote: {
      route,
      amountInBaseUnits: amount,
      amountOutBaseUnits: '2335000',
      observedAt: new Date(nowMs - 1_000).toISOString(),
      fee: { asset: 'ETH', amountBaseUnits: '3000000000000000' },
    },
    minimumOutBaseUnits: '2300000',
    deadline: new Date(nowMs + 60_000).toISOString(),
    action: 'EXECUTE',
  });

  // 1. Confirmed swap
  const confirmed = await gateway.swap(makeIntent('decision:live:eth-confirm:1'));
  assert.equal(confirmed.status, 'CONFIRMED');
  assert.equal(confirmed.receipt.transactionId, capturedTxHash);
  assert.equal(confirmed.receipt.venue, 'uniswap-v4');
  assert.equal(confirmed.receipt.network, 'ethereum-sepolia');
  assert.equal(confirmed.receipt.actualOutBaseUnits, '2330000');
  assert.equal(confirmed.receipt.treasuryPermit.hookAddress, hook.toLowerCase());
  assert.equal(confirmed.receipt.treasuryPermit.treasurySigner, treasurySigner.address);
  assert.equal(broadcastRawTxs.length, 1);

  // 2. Preflight eth_call revert fails closed and releases reservation without broadcasting
  simShouldRevert = true;
  const reverted = await gateway.swap(makeIntent('decision:live:eth-revert:1'));
  assert.deepEqual(reverted, { status: 'FAILED', reason: 'SWAP_PRECHECK_FAILED' });
  assert.equal(broadcastRawTxs.length, 1);

  // 3. Budget cap exceedance fails closed
  simShouldRevert = false;
  const overBudget = await gateway.swap(makeIntent('decision:live:eth-cap:1', '9000000000000000'));
  assert.deepEqual(overBudget, { status: 'FAILED', reason: 'SWAP_RESERVATION_REJECTED' });
  assert.equal(broadcastRawTxs.length, 1);

  // 4. Operator pause fails closed before reservation
  treasury.pausedRef.value = true;
  // Wait: paused callback passed to gateway triggers OPERATOR_PAUSED too:
  const pausedGateway = createUniswapV4TraderGateway({
    config: {
      network: 'ethereum-sepolia',
      chainId: 11155111,
      rpcUrl: 'https://sepolia-rpc.example.test',
      explorerTxBaseUrl: 'https://sepolia.etherscan.io/tx',
      payerEvmAddress: traderWallet.address,
      universalRouterAddress: UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'].universalRouter,
      permit2Address: UNISWAP_V4_DEPLOYMENTS['ethereum-sepolia'].permit2,
      pool,
      poolId,
      inputAddress: ZeroAddress,
      outputAddress: usdc,
      inputAssetKey: 'ETH',
      maxGasFeeWei: '3000000000000000',
      gasLimit: 300_000,
    },
    privateKey: traderWallet.privateKey,
    treasurySignerPrivateKey: treasurySigner.privateKey,
    treasury,
    paused: () => true,
    now: () => new Date(nowMs),
  });
  const pausedRes = await pausedGateway.swap(makeIntent('decision:live:eth-pause:1'));
  assert.deepEqual(pausedRes, { status: 'FAILED', reason: 'OPERATOR_PAUSED' });
});

test('runPaidResearchTrade executes Uniswap v4 swap + economics skip on matching EVM event and produces HCS-ready digest', async () => {
  const usdc = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
  const hook = '0x970003Cf639a23F273D7B4194f819751aAdAc080';
  const refRoute = {
    network: 'ethereum-sepolia',
    chainId: 11155111,
    poolId: '0x3390c733d8252e864d4ce769398dd3fb8680d1f626719e8d7736d062665f0987',
    input: { address: ZeroAddress, decimals: 18 },
    output: { address: usdc, decimals: 6 },
  };
  const execRoute = {
    network: 'ethereum-sepolia',
    chainId: 11155111,
    poolId: '0xdebbea0fd5f9c2eb0e23f3df7ed6053bdf45d830913fc2ea23ac353658fcd427',
    input: { address: ZeroAddress, decimals: 18 },
    output: { address: usdc, decimals: 6 },
  };
  const market = {
    direction: 'BUY',
    executionVenue: 'uniswap-v4',
    reference: refRoute,
    saucerSwap: execRoute,
    uniswapExecution: execRoute,
  };

  const eventId = 'evt:feed:live:coindesk-eth:1';
  const ethEvent = {
    id: eventId,
    dataSource: 'live',
    sourceId: 'src:feed:live:coindesk_rss',
    deduplicationKey: buildProviderDeduplicationKey('coindesk_rss', 'coindesk-eth-001'),
    kind: 'official_announcement',
    observedAt: '2026-12-05T10:00:00Z',
    publishedAt: '2026-12-05T09:59:30Z',
    asset: { symbol: 'USDC', network: 'ethereum-sepolia', address: usdc, decimals: 6 },
    summary: 'Ethereum Sepolia USDC institutional pool catalyst confirmed.',
    evidence: {
      kind: 'primary_source',
      url: 'https://www.coindesk.com/markets/2026/12/05/ethereum-example',
      permalink: 'https://www.coindesk.com/markets/2026/12/05/ethereum-example',
      provider: 'coindesk_rss',
      providerEventId: 'coindesk-eth-001',
    },
    validationOutcome: 'verified_announcement',
  };
  const pair = await generateEd25519KeyPair({
    issuerId: fixtureSignalVerificationKey.issuerId,
    keyId: 'k-test-1',
    validFrom: '2026-12-01T00:00:00Z',
  });
  const verKey = pair.verificationKey;
  const offer = {
    offerId: `offer:${eventId}`,
    eventId,
    dataSource: 'live',
    topic: 'official-announcement',
    asset: { symbol: 'USDC', network: 'ethereum-sepolia', address: usdc, decimals: 6 },
    issuerId: verKey.issuerId,
    keyId: verKey.keyId,
    validitySeconds: 900,
    priceBaseUnits: '50000',
    paymentAsset: '0.0.429274',
    network: 'hedera-testnet',
    recipient: '0.0.11754703',
    expiresAt: '2026-12-05T10:30:00Z',
  };
  const signalPayload = {
    serializationVersion: 'kantora.signal.v1',
    signalId: `sig:${eventId}`,
    eventId,
    dataSource: 'live',
    topic: 'official-announcement',
    asset: { symbol: 'USDC', network: 'ethereum-sepolia', address: usdc, decimals: 6 },
    outcome: 'BUY',
    summary: 'Verified CoinDesk announcement points to ETH accumulation catalyst.',
    evidence: { url: ethEvent.evidence.url },
    observedAt: ethEvent.observedAt,
    issuedAt: '2026-12-05T10:00:05Z',
    expiresAt: '2026-12-05T10:20:00Z',
    issuer: {
      id: verKey.issuerId,
      keyId: verKey.keyId,
      algorithm: 'Ed25519',
    },
    inference: { model: 'fixture-model', network: 'rhizo-testnet', cost: { asset: 'HBAR', amountBaseUnits: '1000' }, latencyMs: 120 },
  };
  const validSignal = await signResearchSignal(signalPayload, pair.privateKeyPkcs8Base64);

  async function runScenario(grossBenefitBaseUnits) {
    const records = decisionStore();
    const events = new InMemoryDurableIngestionStore();
    await events.persistEventsWithCursor({
      sourceId: ethEvent.sourceId,
      cursor: null,
      events: [ethEvent],
      completedAt: ethEvent.observedAt,
    });
    const now = () => new Date('2026-12-05T10:01:00.000Z');
    const txHash = '0x' + 'ab'.repeat(32);

    const adapters = {
      dataSource: 'live',
      events,
      decisions: records,
      now,
      quotes: {
        async quote(_venue, route, amountInBaseUnits) {
          return {
            route,
            amountInBaseUnits,
            amountOutBaseUnits: '2335000',
            observedAt: '2026-12-05T10:00:55.000Z',
            blockNumber: '0xbb6200',
            poolFeePips: 3000,
            fee: { asset: 'ETH', amountBaseUnits: route.poolId === execRoute.poolId ? '3000000000000000' : '0' },
          };
        },
      },
      research: {
        findOffer: async () => offer,
        purchase: async (order) => ({
          status: 'PURCHASED',
          response: {
            offerId: order.offerId,
            receipt: {
              ...fixturePaymentReceipt,
              buyer: '0.0.11754702',
              recipient: offer.recipient,
              asset: offer.paymentAsset,
              network: offer.network,
              amountBaseUnits: offer.priceBaseUnits,
              idempotencyKey: order.idempotencyKey,
              settledAt: '2026-12-05T10:01:00.000Z',
            },
            signal: validSignal,
            verificationKey: verKey,
            publicationPermission: true,
            replayed: false,
          },
        }),
        lookup: async () => ({ status: 'UNKNOWN' }),
        resolveTrustedKey: async () => verKey,
      },
      swap: {
        sizeLimits: async () => ({
          mandateBaseUnits: '100000000000000',
          liquidityBaseUnits: '100000000000000',
          spendableBaseUnits: '500000000000000',
        }),
        estimate: async () => ({
          grossBenefitBaseUnits,
          researchCostBaseUnits: '50000',
          executionCostBaseUnits: '250000',
          evidence: 'Predicted benefit vs ETH gas & Research cost',
          validUntil: '2026-12-05T10:15:00.000Z',
        }),
        allocateTransactionId: async (decisionId) => `evm:11155111:${decisionId}`,
        submit: async () => ({
          status: 'CONFIRMED',
          receipt: {
            transactionId: txHash,
            settledAt: '2026-12-05T10:01:00.000Z',
            actualInBaseUnits: '50000000000000',
            actualOutBaseUnits: '2335000',
            fee: { asset: 'ETH', amountBaseUnits: '200000000000000' },
            evidenceUrl: `https://sepolia.etherscan.io/tx/${txHash}`,
            venue: 'uniswap-v4',
            network: 'ethereum-sepolia',
            treasuryPermit: {
              hookAddress: hook.toLowerCase(),
              treasurySigner: '0x3a82dE5581725A9C5EB532D19Bd71f9A42502085',
              decisionIdHash: hashDecisionId(`decision:live:${eventId}`),
              maxAmountIn: '50000000000000',
              expiresAt: '2026-12-05T10:03:00.000Z',
            },
          },
        }),
        lookup: async () => ({ status: 'UNKNOWN' }),
      },
    };

    const tradeInput = {
      eventId,
      market,
      research: {
        buyer: '0.0.11754702',
        issuerId: verKey.issuerId,
        topic: 'official-announcement',
        maxPriceBaseUnits: offer.priceBaseUnits,
        remainingBudgetBaseUnits: offer.priceBaseUnits,
        expectedPaymentAsset: offer.paymentAsset,
        expectedNetwork: offer.network,
        expectedRecipient: offer.recipient,
        publicationPermission: true,
      },
      requestedAmountBaseUnits: '50000000000000',
      maxQuoteAgeMs: 30_000,
      maxReferenceShortfallBps: 500,
      maxSlippageBps: 200,
      swapTtlMs: 120_000,
      minimumBenefitBaseUnits: '1',
    };

    // Baseline + execute / skip
    await runPaidResearchTrade(tradeInput, adapters);
    return runPaidResearchTrade(tradeInput, adapters);
  }

  const executed = await runScenario('500000');
  assert.equal(executed.phase, 'COMPLETE');
  assert.equal(executed.result.action, 'EXECUTE', JSON.stringify(executed.result));
  assert.equal(executed.result.swapReceipt.venue, 'uniswap-v4');
  assert.match(executed.result.swapReceipt.transactionId, /^0x[0-9a-f]{64}$/);
  const ev = projectDecisionEvidence(executed);
  assert.equal(ev.executionVenue, 'uniswap-v4');
  assert.equal(ev.executionNetwork, 'ethereum-sepolia');
  assert.equal(ev.finalQuotes.execution.poolId, execRoute.poolId);
  assert.equal(ev.swapReceipt.treasuryPermit.hookAddress, hook.toLowerCase());
  const digest = await decisionDigest(executed);
  assert.match(digest, /^[0-9a-f]{64}$/);

  const skippedEconomics = await runScenario('100000'); // gross 100k < research 50k + exec 250k
  assert.equal(skippedEconomics.phase, 'COMPLETE');
  assert.equal(skippedEconomics.result.action, 'SKIP');
  assert.equal(skippedEconomics.result.reason, 'INSUFFICIENT_EXPECTED_BENEFIT');
});

test('createMultiVenueTradingRuntime isolates Ethereum events to EVM runtime and Hedera events to SaucerSwap runtime', async () => {
  const usdc = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
  const hederaMarket = {
    direction: 'BUY',
    executionVenue: 'saucerswap-v2',
    reference: { network: 'sepolia', chainId: 11155111, poolId: 'ref', input: { address: usdc, decimals: 6 }, output: { address: '0x0000000000000000000000000000000000003ad2', decimals: 8 } },
    saucerSwap: { network: 'hedera-testnet', chainId: 296, poolId: '0x80a50f005517ff37550a9315fd8cd790b2bd1860', input: { address: '0x0000000000000000000000000000000000068cda', decimals: 6 }, output: { address: '0x0000000000000000000000000000000000003ad2', decimals: 8 } },
  };
  const evmMarket = {
    direction: 'SELL',
    executionVenue: 'uniswap-v4',
    reference: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'ref-v4', input: { address: ZeroAddress, decimals: 18 }, output: { address: usdc, decimals: 6 } },
    saucerSwap: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'exec-v4', input: { address: ZeroAddress, decimals: 18 }, output: { address: usdc, decimals: 6 } },
    uniswapExecution: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'exec-v4', input: { address: ZeroAddress, decimals: 18 }, output: { address: usdc, decimals: 6 } },
  };

  const hederaSeen = [];
  const evmSeen = [];
  const eventsById = new Map([
    ['evt:eth', { id: 'evt:eth', asset: { symbol: 'ETH', network: 'ethereum-sepolia', decimals: 18 } }],
    ['evt:hbar', { id: 'evt:hbar', asset: { symbol: 'WHBAR', network: 'hedera-testnet', address: '0.0.15058', decimals: 8 } }],
  ]);

  const multi = createMultiVenueTradingRuntime({
    hedera: {
      venue: 'saucerswap-v2',
      market: hederaMarket,
      async runCycle(filter) {
        hederaSeen.push(...Array.from(filter?.allowedEventIds ?? []));
        return { attempted: hederaSeen.length, completed: 0, errors: 0 };
      },
      close() {},
    },
    evm: {
      venue: 'uniswap-v4',
      market: evmMarket,
      async runCycle(filter) {
        evmSeen.push(...Array.from(filter?.allowedEventIds ?? []));
        return { attempted: evmSeen.length, completed: 1, errors: 0 };
      },
      close() {},
    },
    events: {
      async getEventById(id) {
        return eventsById.get(id);
      },
    },
    decisions: {
      async read(decisionId) {
        if (decisionId === 'decision:live:evt:recover-evm') {
          return { baseline: { input: { market: { executionVenue: 'uniswap-v4' } } } };
        }
        return undefined;
      },
      async listRunnableEvents(mode) {
        return mode === 'recover' ? ['evt:recover-evm'] : ['evt:eth', 'evt:hbar'];
      },
    },
  });

  const summary = await multi.runCycle();
  assert.deepEqual(multi.executionVenues, ['saucerswap-v2', 'uniswap-v4']);
  assert.deepEqual(evmSeen.sort(), ['evt:eth', 'evt:recover-evm']);
  assert.deepEqual(hederaSeen, ['evt:hbar']);
  assert.equal(summary.attempted, 3);
  assert.equal(summary.completed, 1);
});

test('parseEvmTradingRuntimeConfig parses example Sepolia Uniswap v4 config cleanly', () => {
  const manifest = parseHederaDeploymentManifest(
    JSON.parse(readFileSync(resolve(ROOT, 'deployments/hedera-testnet.manifest.json'), 'utf8')),
  );
  const example = JSON.parse(
    readFileSync(resolve(ROOT, 'deployments/trader-uniswap-v4-sepolia.example.json'), 'utf8'),
  );
  const parsed = parseEvmTradingRuntimeConfig(example, manifest, 'kantora-research-testnet');
  assert.equal(parsed.network, 'ethereum-sepolia');
  assert.equal(parsed.chainId, 11155111);
  assert.equal(parsed.trade.market.executionVenue, 'uniswap-v4');
  assert.equal(parsed.trade.market.uniswapExecution?.network, 'ethereum-sepolia');
  assert.equal(parsed.inputAssetKey, 'ETH');
  assert.ok(parsed.limits.has('ETH'));

  const withReward = {
    ...example,
    testnetReward: {
      commitment: 'kantora-sepolia-test',
      grossBenefitBaseUnits: '5000000',
    },
  };
  delete withReward.benefitUrl;
  const parsedReward = parseEvmTradingRuntimeConfig(withReward, manifest, 'kantora-research-testnet');
  assert.equal(parsedReward.benefitUrl, undefined);
  assert.deepEqual(parsedReward.testnetReward, {
    commitment: 'kantora-sepolia-test',
    grossBenefitBaseUnits: '5000000',
  });
});

test('matchesMarketAsset maps canonical Ethereum Mainnet observation assets to Sepolia Uniswap v4 markets', () => {
  const sepoliaUsdc = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
  const sepoliaWeth = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
  const usdcMarket = {
    direction: 'BUY',
    executionVenue: 'uniswap-v4',
    reference: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'ref', input: { address: ZeroAddress, decimals: 18 }, output: { address: sepoliaUsdc, decimals: 6 } },
    saucerSwap: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'exec', input: { address: ZeroAddress, decimals: 18 }, output: { address: sepoliaUsdc, decimals: 6 } },
    uniswapExecution: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'exec', input: { address: ZeroAddress, decimals: 18 }, output: { address: sepoliaUsdc, decimals: 6 } },
  };
  const ethMarket = {
    ...usdcMarket,
    reference: { ...usdcMarket.reference, input: { address: sepoliaUsdc, decimals: 6 }, output: { address: ZeroAddress, decimals: 18 } },
    saucerSwap: { ...usdcMarket.saucerSwap, input: { address: sepoliaUsdc, decimals: 6 }, output: { address: ZeroAddress, decimals: 18 } },
    uniswapExecution: { ...usdcMarket.uniswapExecution, input: { address: sepoliaUsdc, decimals: 6 }, output: { address: ZeroAddress, decimals: 18 } },
  };
  const wethMarket = {
    ...usdcMarket,
    uniswapExecution: { ...usdcMarket.uniswapExecution, input: { address: sepoliaUsdc, decimals: 6 }, output: { address: sepoliaWeth, decimals: 18 } },
  };

  assert.equal(matchesMarketAsset({ symbol: 'USDC', network: 'ethereum-mainnet', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 }, usdcMarket), true);
  assert.equal(matchesMarketAsset({ symbol: 'USDT', network: 'ethereum-mainnet', address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 }, usdcMarket), false);
  assert.equal(matchesMarketAsset({ symbol: 'USDC', network: 'ethereum-mainnet', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 18 }, usdcMarket), false);
  assert.equal(matchesMarketAsset({ symbol: 'USDC', network: 'hedera-testnet', address: '0.0.429274', decimals: 6 }, usdcMarket), false);

  assert.equal(matchesMarketAsset({ symbol: 'WETH', network: 'ethereum-mainnet', address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18 }, ethMarket), true);
  assert.equal(matchesMarketAsset({ symbol: 'ETH', network: 'ethereum-mainnet', decimals: 18 }, ethMarket), true);
  assert.equal(matchesMarketAsset({ symbol: 'WETH', network: 'ethereum-mainnet', address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18 }, wethMarket), true);
  assert.equal(matchesMarketAsset({ symbol: 'USDC', network: 'ethereum-mainnet', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 }, ethMarket), false);
});

test('createEvmTestnetBenefitEstimator evaluates Sepolia quotes + Kraken ETHUSD/USDCUSD and rejects invalid states', async () => {
  const nowIso = '2026-12-06T10:00:10.000Z';
  const nowMs = Date.parse(nowIso);
  const estimator = createEvmTestnetBenefitEstimator({
    outputAsset: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238',
    referencePoolId: '0xrefpool',
    executionPoolId: '0xexecpool',
    grossBenefitBaseUnits: '5000000',
    commitment: 'test-commitment',
    maxReferenceShortfallBps: 750,
    maxQuoteAgeMs: 45_000,
    nowMs: () => nowMs,
    fetchImpl: async () => new globalThis.Response(JSON.stringify({
      error: [],
      result: {
        XETHZUSD: { b: ['1400.00000'] },
        USDCUSD: { a: ['1.00000000'] },
      },
    }), { status: 200, headers: { date: 'Sun, 06 Dec 2026 10:00:05 GMT' } }),
  });

  const estimate = await estimator({
    eventId: 'evt:evm:live:0x123:0',
    outputAsset: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238',
    paymentAsset: '0.0.429274',
    priceBaseUnits: '50000',
    minimumOutBaseUnits: '400000',
    snapshots: {
      reference: {
        route: { chainId: 11155111, poolId: '0xrefpool' },
        observedAt: '2026-12-06T10:00:05.000Z',
        amountOutBaseUnits: '450000',
      },
      execution: {
        route: { chainId: 11155111, poolId: '0xexecpool' },
        observedAt: '2026-12-06T10:00:06.000Z',
        amountOutBaseUnits: '437500',
        fee: { asset: 'ETH', amountBaseUnits: '1000000000000000' },
      },
    },
  });
  assert.equal(estimate.grossBenefitBaseUnits, '5000000');
  assert.equal(estimate.researchCostBaseUnits, '50000');
  assert.equal(estimate.executionCostBaseUnits, '1400000');
  assert.match(estimate.evidence, /Kraken ETH\/USD bid 1400\.00000/);

  await assert.rejects(() => estimator({
    eventId: 'evt:evm:live:0x123:0',
    outputAsset: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238',
    paymentAsset: '0.0.429274',
    priceBaseUnits: '50000',
    minimumOutBaseUnits: '400000',
    snapshots: {
      reference: {
        route: { chainId: 11155111, poolId: '0xwrongpool' },
        observedAt: '2026-12-06T10:00:05.000Z',
        amountOutBaseUnits: '450000',
      },
      execution: {
        route: { chainId: 11155111, poolId: '0xexecpool' },
        observedAt: '2026-12-06T10:00:06.000Z',
        amountOutBaseUnits: '437500',
        fee: { asset: 'ETH', amountBaseUnits: '1000000000000000' },
      },
    },
  }), /Unexpected Sepolia quote/);

  await assert.rejects(() => estimator({
    eventId: 'evt:evm:live:0x123:0',
    outputAsset: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238',
    paymentAsset: '0.0.429274',
    priceBaseUnits: '50000',
    minimumOutBaseUnits: '400000',
    snapshots: {
      reference: {
        route: { chainId: 11155111, poolId: '0xrefpool' },
        observedAt: '2026-12-06T10:00:05.000Z',
        amountOutBaseUnits: '500000',
      },
      execution: {
        route: { chainId: 11155111, poolId: '0xexecpool' },
        observedAt: '2026-12-06T10:00:06.000Z',
        amountOutBaseUnits: '400000',
        fee: { asset: 'ETH', amountBaseUnits: '1000000000000000' },
      },
    },
  }), /shortfall exceeds/i);
});

test('matchesMarketAsset handles addressless Hedera HBAR/WHBAR and USDC plus addressless Sepolia USDC', () => {
  const hederaWhbarMarket = {
    direction: 'BUY',
    executionVenue: 'saucerswap-v2',
    reference: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'ref', input: { address: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', decimals: 6 }, output: { address: '0xdeeb71ca54fec36543b9507e1d1d21ad9c8b967d', decimals: 8 } },
    saucerSwap: { network: 'hedera-testnet', chainId: 296, poolId: '0x80a50f005517ff37550a9315fd8cd790b2bd1860', input: { address: '0x0000000000000000000000000000000000068cda', decimals: 6 }, output: { address: '0x0000000000000000000000000000000000003ad2', decimals: 8 } },
  };
  const hederaSellUsdcMarket = {
    ...hederaWhbarMarket,
    direction: 'SELL',
  };
  const sepoliaUsdcMarket = {
    direction: 'BUY',
    executionVenue: 'uniswap-v4',
    reference: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'ref-v4', input: { address: ZeroAddress, decimals: 18 }, output: { address: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', decimals: 6 } },
    saucerSwap: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'exec-v4', input: { address: ZeroAddress, decimals: 18 }, output: { address: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', decimals: 6 } },
    uniswapExecution: { network: 'ethereum-sepolia', chainId: 11155111, poolId: 'exec-v4', input: { address: ZeroAddress, decimals: 18 }, output: { address: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', decimals: 6 } },
  };

  assert.equal(matchesMarketAsset({ symbol: 'HBAR', network: 'hedera-testnet', decimals: 8 }, hederaWhbarMarket), true);
  assert.equal(matchesMarketAsset({ symbol: 'WHBAR', network: 'hedera-testnet', decimals: 8 }, hederaWhbarMarket), true);
  assert.equal(matchesMarketAsset({ symbol: 'HBAR', network: 'hedera-testnet', decimals: 6 }, hederaWhbarMarket), false);
  assert.equal(matchesMarketAsset({ symbol: 'USDC', network: 'hedera-testnet', decimals: 6 }, hederaWhbarMarket), false);
  assert.equal(matchesMarketAsset({ symbol: 'USDC', network: 'hedera-testnet', decimals: 6 }, hederaSellUsdcMarket), true);
  assert.equal(matchesMarketAsset({ symbol: 'USDC', network: 'ethereum-sepolia', decimals: 6 }, sepoliaUsdcMarket), true);
});

test('summarizeSettlement infers legacy Hedera venue/network without changing projectDecisionEvidence or decisionDigest', async () => {
  const legacyReceipt = {
    transactionId: '0.0.11754702@1796528663.152710710',
    settledAt: '2026-12-06T03:44:30.589Z',
    actualInBaseUnits: '1000',
    actualOutBaseUnits: '1941511',
    fee: { asset: 'HBAR', amountBaseUnits: '22107360' },
    evidenceUrl: 'https://hashscan.io/testnet/transaction/0.0.11754702-1796528663-152710710',
  };
  const legacyBaseline = {
    action: 'SKIP',
    reason: 'PAID_RESEARCH_REQUIRED',
    ruleVersion: 'paid-research-v1',
    capturedAt: '2026-12-06T03:42:00.000Z',
    amountInBaseUnits: '1000',
    input: {
      market: {
        saucerSwap: { network: 'hedera-testnet' },
      },
    },
    event: {
      kind: 'wallet_swap',
      evidence: { url: 'https://hashscan.io/testnet/transaction/0.0.11749713-1796516047-974265727' },
    },
  };
  const legacyRecord = {
    decision: {
      id: 'decision:live:evt:hedera:live:0.0.11749713-1796516047-974265727:0',
      dataSource: 'live',
      eventId: 'evt:hedera:live:0.0.11749713-1796516047-974265727:0',
    },
    baseline: legacyBaseline,
    phase: 'COMPLETE',
    researchPublication: { permitted: false },
    result: { action: 'EXECUTE', swapReceipt: legacyReceipt },
  };

  assert.deepEqual(summarizeSettlement(legacyReceipt, inferSettlementVenue(legacyBaseline)), {
    transactionId: '0.0.11754702@1796528663.152710710',
    settledAt: '2026-12-06T03:44:30.589Z',
    venue: 'saucerswap-v2',
    network: 'hedera-testnet',
  });
  assert.deepEqual(summarizeSettlement(legacyReceipt), {
    transactionId: '0.0.11754702@1796528663.152710710',
    settledAt: '2026-12-06T03:44:30.589Z',
    venue: 'saucerswap-v2',
    network: 'hedera-testnet',
  });

  const evidence = projectDecisionEvidence(legacyRecord);
  assert.equal(evidence.executionVenue, undefined);
  assert.equal('venue' in (evidence.swapReceipt ?? {}), false);
  assert.equal('network' in (evidence.swapReceipt ?? {}), false);
  assert.equal(
    await decisionDigest(legacyRecord),
    'b5c181893639e2ec07e834adae281cd61a680573a467247b38845c33231ac8f5',
  );
});

test('PostgresTreasuryStore.syncConfirmedBalances updates external deposits safely and skips when intents are reserved or pending', async () => {
  const scopeKey = 'hedera-testnet:0.0.11754702';
  const scopes = new Map([[scopeKey, { operator_paused: false }]]);
  const budgets = new Map([
    ['hedera-testnet:0.0.11754702:0.0.429274', '49000'],
    ['hedera-testnet:0.0.11754702:HBAR', '2380293794'],
  ]);
  const intents = [];
  const updateSqlCalls = [];

  const mockDb = {
    async query(sql, params = []) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      if (norm.startsWith('SELECT operator_paused FROM treasury_funding_scopes')) {
        const s = scopes.get(`${String(params[0])}:${String(params[1])}`);
        return { rows: s ? [s] : [] };
      }
      if (norm.startsWith('SELECT 1 FROM treasury_intents')) {
        const active = intents.some((i) => i.network === params[0] && i.payer === params[1] && (i.status === 'reserved' || i.status === 'pending'));
        return { rows: active ? [{ '?column?': 1 }] : [] };
      }
      if (norm.startsWith('UPDATE treasury_asset_budgets SET confirmed_balance = $4::numeric')) {
        updateSqlCalls.push(params);
        const key = `${String(params[0])}:${String(params[1])}:${String(params[2])}`;
        const prev = budgets.get(key);
        if (prev !== undefined && prev !== String(params[3])) {
          budgets.set(key, String(params[3]));
          return { rows: [{ asset: String(params[2]) }] };
        }
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${norm}`);
    },
    async withTransaction(fn) {
      return fn({
        query: (sql, params) => mockDb.query(sql, params),
      });
    },
  };

  const store = new PostgresTreasuryStore(mockDb);
  const scope = { network: 'hedera-testnet', payer: '0.0.11754702' };

  const updated = await store.syncConfirmedBalances(
    scope,
    new Map([
      ['0.0.429274', 20_049_000n],
      ['HBAR', 2_380_293_794n],
    ]),
  );
  assert.equal(updated, 1);
  assert.equal(budgets.get('hedera-testnet:0.0.11754702:0.0.429274'), '20049000');
  assert.equal(updateSqlCalls.length, 2);
  assert.equal(updateSqlCalls[0]?.[3], '20049000');

  // With a pending/reserved intent in flight, no updates may occur.
  intents.push({ network: 'hedera-testnet', payer: '0.0.11754702', status: 'pending' });
  const callsBefore = updateSqlCalls.length;
  const skipped = await store.syncConfirmedBalances(scope, new Map([['0.0.429274', 999n]]));
  assert.equal(skipped, 0);
  assert.equal(budgets.get('hedera-testnet:0.0.11754702:0.0.429274'), '20049000');
  assert.equal(updateSqlCalls.length, callsBefore);
});



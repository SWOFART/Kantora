import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argv, env } from 'node:process';
import { parseHederaDeploymentManifest } from '../packages/contracts/src/deployment-manifest.mts';
import { parseEvmTradingRuntimeConfig } from '../apps/server/src/trader/runtime-config.mts';
import { createUniswapV4LiveQuoteProvider } from '../apps/server/src/trader/live-quotes.mts';
import { readMarketQuotes } from '../apps/server/src/trader/market-quotes.mts';
import {
  createUniswapV4TraderGateway,
  encodeUniswapV4ExactInputSingleCalldata,
} from '../apps/server/src/evm/uniswap-v4-gateway.mts';
import {
  addressFromPrivateKey,
  hashDecisionId,
  signTreasurySwapPermit,
} from '../apps/server/src/evm/treasury-permit.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = resolve(ROOT, 'deployments/hedera-testnet.manifest.json');
const DEFAULT_CONFIG_PATH = resolve(ROOT, 'deployments/trader-uniswap-v4-sepolia.example.json');
const ZERO_ADDRESS = '0x' + '0'.repeat(40);

function readArgValue(flag) {
  const index = argv.indexOf(flag);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
}

const dryRun = argv.includes('--dry-run');
const configPath = resolve(ROOT, readArgValue('--config') ?? env.KANTORA_EVM_TRADER_CONFIG_PATH?.trim() ?? DEFAULT_CONFIG_PATH);

const manifest = parseHederaDeploymentManifest(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')));
const rawConfig = JSON.parse(readFileSync(configPath, 'utf8'));
const privateKey = env.SEPOLIA_TRADER_PRIVATE_KEY?.trim() || env.EVM_TRADER_PRIVATE_KEY?.trim();
const treasuryKey = env.EVM_TREASURY_SIGNER_PRIVATE_KEY?.trim() || privateKey;

if (privateKey) {
  rawConfig.execution.payerEvmAddress = addressFromPrivateKey(privateKey);
}

const settings = parseEvmTradingRuntimeConfig(rawConfig, manifest, 'kantora-research-testnet');
const quoteProvider = createUniswapV4LiveQuoteProvider(settings.quotes);
const amountIn = BigInt(settings.trade.requestedAmountBaseUnits);
const now = () => new Date();

const quoteCheck = await readMarketQuotes(
  quoteProvider,
  settings.quotes.market,
  amountIn,
  now,
  settings.trade.maxQuoteAgeMs,
  settings.trade.maxReferenceShortfallBps,
);

if (!quoteCheck.ok) {
  throw new Error(`Uniswap v4 quote check failed: ${quoteCheck.reason}`);
}

const execQuote = quoteCheck.quotes.execution ?? quoteCheck.quotes.saucerSwap;
const minOut = BigInt(execQuote.amountOutBaseUnits) * BigInt(10_000 - settings.trade.maxSlippageBps) / 10_000n;
const deadlineSec = BigInt(Math.floor(now().getTime() / 1000) + Math.floor(settings.trade.swapTtlMs / 1000));
const decisionId = readArgValue('--decision-id') ?? `decision:cli:uniswap-v4:${String(Math.floor(now().getTime() / 1000))}`;

let hookData = '0x';
if (settings.quotes.execution.pool.hooks !== ZERO_ADDRESS && treasuryKey) {
  const permit = await signTreasurySwapPermit(treasuryKey, {
    chainId: settings.chainId,
    hookAddress: settings.quotes.execution.pool.hooks,
    poolId: execQuote.route.poolId,
    decisionIdHash: hashDecisionId(decisionId),
    zeroForOne: settings.inputAddress === settings.quotes.execution.pool.currency0,
    maxAmountIn: amountIn,
    expiry: deadlineSec,
  });
  hookData = permit.hookData;
}

if (dryRun) {
  const calldata = encodeUniswapV4ExactInputSingleCalldata({
    pool: settings.quotes.execution.pool,
    zeroForOne: settings.inputAddress === settings.quotes.execution.pool.currency0,
    amountIn,
    amountOutMinimum: minOut,
    hookData,
    deadline: deadlineSec,
  });
  const simRes = await globalThis.fetch(settings.quotes.execution.rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{
        from: settings.payerEvmAddress,
        to: settings.universalRouterAddress,
        value: settings.inputAddress === ZERO_ADDRESS ? '0x' + amountIn.toString(16) : '0x0',
        data: calldata,
      }, 'latest'],
    }),
  });
  const simJson = await simRes.json();
  if (simJson.error) {
    throw new Error(`UniversalRouter eth_call simulation failed: ${JSON.stringify(simJson.error)}`);
  }
  globalThis.console.log(JSON.stringify({
    ok: true,
    mode: 'dry-run',
    network: settings.network,
    chainId: settings.chainId,
    payerEvmAddress: settings.payerEvmAddress,
    amountInBaseUnits: String(amountIn),
    expectedOutBaseUnits: execQuote.amountOutBaseUnits,
    minimumOutBaseUnits: String(minOut),
    referenceBlock: quoteCheck.quotes.reference.blockNumber,
    executionBlock: execQuote.blockNumber,
    hooked: settings.quotes.execution.pool.hooks !== ZERO_ADDRESS,
    ethCallResult: simJson.result,
  }, null, 2));
} else {
  if (!privateKey) {
    throw new Error('Set SEPOLIA_TRADER_PRIVATE_KEY or EVM_TRADER_PRIVATE_KEY to broadcast a live swap (or use --dry-run)');
  }
  const reservations = new Map();
  const resKey = (k) => `${k.network}:${k.payer}:${k.operation}:${k.idempotencyKey}`;
  const inMemoryTreasury = {
    reserve(intent, at) {
      const k = resKey(intent);
      if (reservations.has(k)) return Promise.resolve({ status: 'EXISTING', reservation: reservations.get(k) });
      const rec = { intent, reservedAt: at.toISOString(), status: 'RESERVED' };
      reservations.set(k, rec);
      return Promise.resolve({ status: 'CREATED', reservation: rec });
    },
    stage(key, txId, isPaused) {
      if (isPaused) return Promise.resolve({ status: 'PAUSED' });
      const rec = reservations.get(resKey(key));
      if (!rec || rec.status !== 'RESERVED') return Promise.resolve({ status: 'NOT_RESERVED' });
      const next = { ...rec, status: 'PENDING', transactionId: txId };
      reservations.set(resKey(key), next);
      return Promise.resolve({ status: 'STAGED', reservation: next });
    },
    async signWhileAllowed(key, txId, isPaused, fn) {
      if (isPaused()) return { status: 'PAUSED' };
      const rec = reservations.get(resKey(key));
      if (!rec || rec.status !== 'PENDING' || rec.transactionId !== txId) return { status: 'NOT_PENDING' };
      return { status: 'SIGNED', signed: await fn({}) };
    },
    reconcile(key, outcome) {
      const rec = reservations.get(resKey(key));
      const next = { ...rec, ...outcome, settledAt: outcome.settledAt.toISOString() };
      reservations.set(resKey(key), next);
      return Promise.resolve(next);
    },
    releaseUnstaged(key, settledAt) {
      const rec = reservations.get(resKey(key));
      if (rec) reservations.set(resKey(key), { ...rec, status: 'FAILED', transactionId: null, actualFee: 0n, settledAt: settledAt.toISOString() });
      return Promise.resolve();
    },
    read(key) {
      return Promise.resolve(reservations.get(resKey(key)));
    },
  };

  const gateway = createUniswapV4TraderGateway({
    config: {
      network: settings.network,
      chainId: settings.chainId,
      rpcUrl: settings.quotes.execution.rpcUrl,
      explorerTxBaseUrl: settings.explorerTxBaseUrl,
      payerEvmAddress: settings.payerEvmAddress,
      universalRouterAddress: settings.universalRouterAddress,
      permit2Address: settings.permit2Address,
      pool: settings.quotes.execution.pool,
      poolId: execQuote.route.poolId,
      inputAddress: settings.inputAddress,
      outputAddress: settings.outputAddress,
      inputAssetKey: settings.inputAssetKey,
      maxGasFeeWei: settings.maxGasFeeWei,
      gasLimit: settings.gasLimit,
    },
    privateKey,
    ...(treasuryKey ? { treasurySignerPrivateKey: treasuryKey } : {}),
    treasury: inMemoryTreasury,
    paused: () => false,
    now,
  });

  const outcome = await gateway.swap({
    decisionId,
    transactionId: gateway.allocateTransactionId(decisionId),
    quote: execQuote,
    minimumOutBaseUnits: String(minOut),
    deadline: new Date(Number(deadlineSec) * 1000).toISOString(),
    action: 'EXECUTE',
  });
  globalThis.console.log(JSON.stringify(outcome, null, 2));
  if (outcome.status !== 'CONFIRMED') {
    throw new Error(`Swap did not confirm: ${JSON.stringify(outcome)}`);
  }
}

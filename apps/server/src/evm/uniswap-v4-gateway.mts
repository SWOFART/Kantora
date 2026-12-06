import {
  AbiCoder,
  Interface,
  Transaction,
  Wallet,
  ZeroAddress,
  getAddress,
  keccak256,
} from 'ethers';
import {
  readObject,
  readPositiveBaseUnits,
} from '../../../../packages/contracts/src/canonical-json.mts';
import type { SqlQueryExecutor } from '../persistence/postgres-stores.mts';
import type { TreasuryIntentKey } from '../persistence/postgres-treasury-store.mts';
import type { UniswapPool } from '../trader/live-quotes.mts';
import type { SwapIntent, SwapOutcome } from '../trader/paid-research-trader.mts';
import type {
  ReservationResult,
  SettlementOutcome,
  SigningResult,
  TreasuryIntent,
  TreasuryReservation,
} from '../treasury/reservations.mts';
import { hashDecisionId, signTreasurySwapPermit } from './treasury-permit.mts';

export const UNIVERSAL_ROUTER_V4_SWAP_COMMAND = '0x10';
export const V4_ACTION_SWAP_EXACT_IN_SINGLE = 0x06;
export const V4_ACTION_SETTLE_ALL = 0x0c;
export const V4_ACTION_TAKE_ALL = 0x0f;

const V4_ACTIONS_SINGLE_EXACT_IN = '0x060c0f';
const ERC20_TRANSFER_TOPIC = keccak256(Buffer.from('Transfer(address,address,uint256)'));

export interface UniswapV4Deployment {
  network: string;
  chainId: number;
  poolManager: string;
  universalRouter: string;
  permit2: string;
  positionManager?: string;
  stateView: string;
  quoter: string;
  explorerTxBaseUrl: string;
}

export const UNISWAP_V4_DEPLOYMENTS: Partial<Record<string, UniswapV4Deployment>> = {
  'ethereum-sepolia': {
    network: 'ethereum-sepolia',
    chainId: 11155111,
    poolManager: '0xE03A1074c86CFeDd5C142C4F04F1a1536e203543',
    universalRouter: '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b',
    permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
    positionManager: '0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4',
    stateView: '0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C',
    quoter: '0x68afa8b853caa7a2d40b0f6aee5c4dbc147c8244',
    explorerTxBaseUrl: 'https://sepolia.etherscan.io/tx',
  },
  'ethereum-mainnet': {
    network: 'ethereum-mainnet',
    chainId: 1,
    poolManager: '0x000000000004444c5dc75cB358380D2e3dE08A90',
    universalRouter: '0x66a9893cc07d91d95644aedd05d03f95e1dba8af',
    permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
    stateView: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227',
    quoter: '0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1',
    explorerTxBaseUrl: 'https://etherscan.io/tx',
  },
};

const coder = AbiCoder.defaultAbiCoder();
const universalRouterAbi = new Interface([
  'function execute(bytes commands, bytes[] inputs, uint256 deadline) payable',
]);
const erc20Abi = new Interface([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
const permit2Abi = new Interface([
  'function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
]);

export interface EvmTreasuryStore {
  reserve(intent: TreasuryIntent, now: Date, operationDailyCap?: bigint): Promise<ReservationResult>;
  stage(key: TreasuryIntentKey, transactionId: string, operatorPaused: boolean): Promise<SigningResult>;
  signWhileAllowed<T>(
    key: TreasuryIntentKey,
    transactionId: string,
    runtimePaused: () => boolean,
    sign: (tx: SqlQueryExecutor) => Promise<T>,
  ): Promise<{ status: 'SIGNED'; signed: T } | { status: 'PAUSED' | 'NOT_PENDING' }>;
  reconcile(key: TreasuryIntentKey, outcome: SettlementOutcome): Promise<TreasuryReservation>;
  releaseUnstaged(key: TreasuryIntentKey, settledAt: Date): Promise<void>;
  read(key: TreasuryIntentKey): Promise<TreasuryReservation | undefined>;
}

export interface UniswapV4TraderConfig {
  network: string;
  chainId: number;
  rpcUrl: string;
  explorerTxBaseUrl: string;
  payerEvmAddress: string;
  universalRouterAddress: string;
  permit2Address: string;
  pool: UniswapPool;
  poolId: string;
  inputAddress: string;
  outputAddress: string;
  inputAssetKey: string;
  maxGasFeeWei: string;
  gasLimit: number;
  receiptTimeoutMs?: number;
  receiptPollIntervalMs?: number;
}

export interface ExactInputSingleCallParams {
  pool: Pick<UniswapPool, 'currency0' | 'currency1' | 'fee' | 'tickSpacing' | 'hooks'>;
  zeroForOne: boolean;
  amountIn: bigint;
  amountOutMinimum: bigint;
  hookData?: string;
  deadline: bigint;
}

export function encodeUniswapV4ExactInputSingleCalldata(input: ExactInputSingleCallParams): string {
  const c0 = getAddress(input.pool.currency0);
  const c1 = getAddress(input.pool.currency1);
  if (c0.toLowerCase() >= c1.toLowerCase()) {
    throw new TypeError('Pool currencies must be sorted (currency0 < currency1)');
  }
  if (input.amountIn <= 0n || input.amountOutMinimum < 0n) {
    throw new RangeError('amountIn must be positive and amountOutMinimum non-negative');
  }
  const hookData = input.hookData ?? '0x';
  if (!/^0x(?:[\da-fA-F]{2})*$/.test(hookData)) {
    throw new TypeError('hookData must be an even-length hex string');
  }

  const inputCurrency = input.zeroForOne ? c0 : c1;
  const outputCurrency = input.zeroForOne ? c1 : c0;
  const params = [
    coder.encode(
      ['tuple(tuple(address,address,uint24,int24,address),bool,uint128,uint128,bytes)'],
      [
        [
          [c0, c1, input.pool.fee, input.pool.tickSpacing, getAddress(input.pool.hooks)],
          input.zeroForOne,
          input.amountIn,
          input.amountOutMinimum,
          hookData,
        ],
      ],
    ),
    coder.encode(['address', 'uint256'], [inputCurrency, input.amountIn]),
    coder.encode(['address', 'uint256'], [outputCurrency, input.amountOutMinimum]),
  ];

  const v4Input = coder.encode(['bytes', 'bytes[]'], [V4_ACTIONS_SINGLE_EXACT_IN, params]);
  return universalRouterAbi.encodeFunctionData('execute', [
    UNIVERSAL_ROUTER_V4_SWAP_COMMAND,
    [v4Input],
    input.deadline,
  ]);
}

function hexString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^0x[\da-fA-F]*$/.test(value)) {
    throw new TypeError(`${name} must be a 0x hex string`);
  }
  return value;
}

function createEvmRpc(url: string, fetchImpl: typeof fetch) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') {
    throw new TypeError('EVM RPC endpoint must use HTTPS');
  }
  return async (method: string, params: readonly unknown[]): Promise<unknown> => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    if (!response.ok) {
      throw new Error(`EVM RPC ${method} returned HTTP ${String(response.status)}`);
    }
    const payload = readObject(await response.json(), 'EVM RPC response');
    if (payload.error !== undefined) {
      const errObj = typeof payload.error === 'object' && payload.error !== null
        ? (payload.error as Record<string, unknown>)
        : {};
      const msg = typeof errObj.message === 'string' ? errObj.message : 'EVM RPC call failed';
      throw new Error(`${method}: ${msg}`);
    }
    if (!Object.hasOwn(payload, 'result')) {
      throw new Error(`EVM RPC ${method} missing result`);
    }
    return payload.result;
  };
}

interface RpcReceiptLog {
  address?: string;
  topics?: unknown[];
  data?: string;
}

interface RpcReceipt {
  status?: string;
  gasUsed?: string;
  effectiveGasPrice?: string;
  blockNumber?: string;
  logs?: RpcReceiptLog[];
}

function extractErc20OutputFromLogs(
  logs: readonly RpcReceiptLog[],
  outputAddress: string,
  recipientAddress: string,
): bigint {
  const targetToken = outputAddress.toLowerCase();
  const targetTopic = '0x' + recipientAddress.toLowerCase().slice(2).padStart(64, '0');
  let total = 0n;
  for (const log of logs) {
    if (typeof log.address !== 'string' || log.address.toLowerCase() !== targetToken) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 3) continue;
    const topic0 = typeof log.topics[0] === 'string' ? log.topics[0].toLowerCase() : '';
    const topic2 = typeof log.topics[2] === 'string' ? log.topics[2].toLowerCase() : '';
    if (topic0 !== ERC20_TRANSFER_TOPIC.toLowerCase() || topic2 !== targetTopic) continue;
    if (typeof log.data === 'string' && /^0x[\da-fA-F]+$/.test(log.data)) {
      total += BigInt(log.data);
    }
  }
  return total;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function createUniswapV4TraderGateway(deps: {
  config: UniswapV4TraderConfig;
  privateKey: string;
  treasurySignerPrivateKey?: string;
  treasury: EvmTreasuryStore;
  paused: () => boolean;
  now: () => Date;
  fetchImpl?: typeof fetch;
}) {
  const { config, treasury, paused, now } = deps;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const rpc = createEvmRpc(config.rpcUrl, fetchImpl);
  const wallet = new Wallet(deps.privateKey);
  const payerAddress = getAddress(config.payerEvmAddress);
  if (wallet.address.toLowerCase() !== payerAddress.toLowerCase()) {
    throw new TypeError('EVM trader private key does not match payerEvmAddress');
  }
  const normalizedPayer = payerAddress.toLowerCase();
  const normalizedInput = config.inputAddress.toLowerCase() === ZeroAddress ? ZeroAddress : getAddress(config.inputAddress).toLowerCase();
  const normalizedOutput = config.outputAddress.toLowerCase() === ZeroAddress ? ZeroAddress : getAddress(config.outputAddress).toLowerCase();
  const normalizedHooks = config.pool.hooks.toLowerCase() === ZeroAddress ? ZeroAddress : getAddress(config.pool.hooks).toLowerCase();
  const routerAddress = getAddress(config.universalRouterAddress);
  const permit2Address = getAddress(config.permit2Address);
  const scope = { network: config.network, payer: normalizedPayer };
  const swapKey = (intent: SwapIntent): TreasuryIntentKey => ({
    ...scope,
    operation: 'SWAP',
    idempotencyKey: intent.decisionId,
  });

  const maxGasFeeWei = BigInt(readPositiveBaseUnits(config.maxGasFeeWei, 'maxGasFeeWei'));
  const gasLimit = BigInt(config.gasLimit);
  if (gasLimit <= 0n) {
    throw new RangeError('gasLimit must be positive');
  }
  const receiptTimeoutMs = config.receiptTimeoutMs ?? 90_000;
  const receiptPollIntervalMs = config.receiptPollIntervalMs ?? 2_000;
  const explorerBase = config.explorerTxBaseUrl.replace(/\/$/, '');

  const permits = new Map<string, {
    hookAddress: string;
    treasurySigner: string;
    decisionIdHash: string;
    maxAmountIn: string;
    expiresAt: string;
  }>();

  async function settleFromReceipt(intent: SwapIntent, txHash: string, stateAmount: bigint): Promise<SwapOutcome> {
    const rawReceipt = await rpc('eth_getTransactionReceipt', [txHash]);
    if (rawReceipt === null || rawReceipt === undefined) {
      return { status: 'UNKNOWN' };
    }
    const receipt = readObject(rawReceipt, 'transaction receipt') as RpcReceipt;
    const blockHex = hexString(receipt.blockNumber, 'receipt.blockNumber');
    const blockObj = readObject(await rpc('eth_getBlockByNumber', [blockHex, false]), 'receipt block');
    const settledAt = new Date(Number(BigInt(hexString(blockObj.timestamp, 'block.timestamp'))) * 1000);
    const gasUsed = BigInt(hexString(receipt.gasUsed, 'receipt.gasUsed'));
    const effectiveGasPrice = BigInt(hexString(receipt.effectiveGasPrice, 'receipt.effectiveGasPrice'));
    const actualFee = gasUsed * effectiveGasPrice;

    const intentKey = swapKey(intent);
    if (receipt.status !== '0x1') {
      await treasury.reconcile(intentKey, {
        status: 'FAILED',
        transactionId: txHash,
        settledAt,
        actualFee,
      });
      return { status: 'FAILED', reason: 'SWAP_FAILED' };
    }

    const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
    let actualOut = 0n;
    if (normalizedOutput !== ZeroAddress) {
      actualOut = extractErc20OutputFromLogs(logs, normalizedOutput, normalizedPayer);
    } else {
      const blockNum = BigInt(blockHex);
      if (blockNum > 0n) {
        const prevBlockHex = '0x' + (blockNum - 1n).toString(16);
        const [balBeforeRaw, balAfterRaw] = await Promise.all([
          rpc('eth_getBalance', [payerAddress, prevBlockHex]),
          rpc('eth_getBalance', [payerAddress, blockHex]),
        ]);
        const delta = BigInt(hexString(balAfterRaw, 'balance after'))
          - BigInt(hexString(balBeforeRaw, 'balance before'))
          + actualFee;
        if (delta > 0n) {
          actualOut = delta;
        }
      }
    }

    if (actualOut < BigInt(intent.minimumOutBaseUnits)) {
      return { status: 'UNKNOWN' };
    }

    await treasury.reconcile(intentKey, {
      status: 'CONFIRMED',
      transactionId: txHash,
      settledAt,
      actualFee,
      actualAmount: stateAmount,
    });
    const permit = permits.get(intent.decisionId);
    return {
      status: 'CONFIRMED',
      receipt: {
        transactionId: txHash,
        settledAt: settledAt.toISOString(),
        actualInBaseUnits: String(stateAmount),
        actualOutBaseUnits: String(actualOut),
        fee: { asset: 'ETH', amountBaseUnits: String(actualFee) },
        evidenceUrl: `${explorerBase}/${encodeURIComponent(txHash)}`,
        venue: 'uniswap-v4',
        network: config.network,
        ...(permit === undefined ? {} : { treasuryPermit: permit }),
      },
    };
  }

  async function verifySwap(intent: SwapIntent): Promise<SwapOutcome> {
    const key = swapKey(intent);
    const state = await treasury.read(key);
    if (state === undefined || state.status === 'RESERVED') return { status: 'UNKNOWN' };
    if (state.status === 'FAILED') return { status: 'FAILED', reason: 'SWAP_FAILED' };
    return settleFromReceipt(intent, state.transactionId, state.intent.amount);
  }

  return {
    allocateTransactionId(decisionId?: string): string {
      const suffix = decisionId && decisionId.trim().length > 0
        ? decisionId
        : keccak256(Buffer.from(String(now().getTime()) + ':' + String(Math.random())));
      return `evm:${String(config.chainId)}:${suffix}`;
    },

    async swapWasStaged(intent: SwapIntent): Promise<boolean> {
      const state = await treasury.read(swapKey(intent));
      return state !== undefined && state.status !== 'RESERVED';
    },

    async swap(
      intent: SwapIntent,
      slotScope?: string,
      recheck?: (tx: SqlQueryExecutor) => Promise<boolean>,
    ): Promise<SwapOutcome> {
      const { route } = intent.quote;
      if (
        route.network !== config.network
        || route.chainId !== config.chainId
        || route.poolId.toLowerCase() !== config.poolId.toLowerCase()
        || route.input.address.toLowerCase() !== normalizedInput
        || route.output.address.toLowerCase() !== normalizedOutput
        || intent.quote.fee.asset !== 'ETH'
        || intent.quote.fee.amountBaseUnits !== String(maxGasFeeWei)
      ) {
        return { status: 'FAILED', reason: 'SWAP_RESERVATION_REJECTED' };
      }

      const deadlineSec = Math.floor(Date.parse(intent.deadline) / 1000);
      const deadlineMs = deadlineSec * 1000;
      const intentKey = swapKey(intent);
      if (!Number.isFinite(deadlineMs) || deadlineMs <= now().getTime()) {
        let held = await treasury.read(intentKey);
        if (held?.status === 'RESERVED') {
          await treasury.releaseUnstaged(intentKey, now());
          held = await treasury.read(intentKey);
        }
        if (held?.status === 'PENDING' || held?.status === 'CONFIRMED') return verifySwap(intent);
        return { status: 'FAILED', reason: 'SWAP_DEADLINE_EXPIRED' };
      }

      if (paused()) {
        return { status: 'FAILED', reason: 'OPERATOR_PAUSED' };
      }

      const amount = BigInt(readPositiveBaseUnits(intent.quote.amountInBaseUnits, 'swap input'));
      const minOut = BigInt(readPositiveBaseUnits(intent.minimumOutBaseUnits, 'swap minimum output'));
      const zeroForOne = normalizedInput === config.pool.currency0.toLowerCase();

      const treasuryIntent: TreasuryIntent = {
        ...intentKey,
        payee: routerAddress.toLowerCase(),
        asset: config.inputAssetKey,
        amount,
        feeAsset: 'ETH',
        expectedFee: maxGasFeeWei,
        ...(slotScope === undefined ? {} : { purchaseSlotScope: slotScope }),
      };

      const reservation = await treasury.reserve(treasuryIntent, now());
      if (reservation.status === 'REJECTED') {
        return { status: 'FAILED', reason: 'SWAP_RESERVATION_REJECTED' };
      }
      if (reservation.reservation.status !== 'RESERVED') {
        return verifySwap(intent);
      }

      const abortReserved = async (reason: 'SWAP_PRECHECK_FAILED' | 'OPERATOR_PAUSED' | 'SWAP_DEADLINE_EXPIRED') => {
        await treasury.releaseUnstaged(intentKey, now());
        return { status: 'FAILED', reason } as const;
      };

      // Preflight: chainId, ETH & token balances, Permit2 allowances, Treasury permit, eth_call simulation
      let calldata: string;
      let ethValue: bigint;
      let signedRawTx: string;
      let txHash: string;
      try {
        const [chainRaw, ethBalanceRaw] = await Promise.all([
          rpc('eth_chainId', []),
          rpc('eth_getBalance', [payerAddress, 'latest']),
        ]);
        if (BigInt(hexString(chainRaw, 'eth_chainId')) !== BigInt(config.chainId)) {
          return await abortReserved('SWAP_PRECHECK_FAILED');
        }
        const ethBalance = BigInt(hexString(ethBalanceRaw, 'eth_getBalance'));
        ethValue = normalizedInput === ZeroAddress ? amount : 0n;
        if (ethBalance < ethValue + maxGasFeeWei) {
          return await abortReserved('SWAP_PRECHECK_FAILED');
        }

        if (normalizedInput !== ZeroAddress) {
          const [balRaw, erc20AllowRaw, permit2AllowRaw] = await Promise.all([
            rpc('eth_call', [{ to: normalizedInput, data: erc20Abi.encodeFunctionData('balanceOf', [payerAddress]) }, 'latest']),
            rpc('eth_call', [{ to: normalizedInput, data: erc20Abi.encodeFunctionData('allowance', [payerAddress, permit2Address]) }, 'latest']),
            rpc('eth_call', [{ to: permit2Address, data: permit2Abi.encodeFunctionData('allowance', [payerAddress, normalizedInput, routerAddress]) }, 'latest']),
          ]);
          const tokenBal = erc20Abi.decodeFunctionResult('balanceOf', hexString(balRaw, 'balanceOf'))[0] as bigint;
          const erc20Allow = erc20Abi.decodeFunctionResult('allowance', hexString(erc20AllowRaw, 'allowance'))[0] as bigint;
          const p2 = permit2Abi.decodeFunctionResult('allowance', hexString(permit2AllowRaw, 'permit2.allowance')) as unknown as [bigint, bigint, bigint];
          const p2Amount = p2[0];
          const p2Expiry = p2[1];
          const nowSec = BigInt(Math.floor(now().getTime() / 1000));
          if (tokenBal < amount || erc20Allow < amount || p2Amount < amount || p2Expiry <= nowSec) {
            return await abortReserved('SWAP_PRECHECK_FAILED');
          }
        }

        let hookData = '0x';
        if (normalizedHooks !== ZeroAddress) {
          const permitKey = deps.treasurySignerPrivateKey;
          if (!permitKey) {
            return await abortReserved('SWAP_PRECHECK_FAILED');
          }
          const permit = await signTreasurySwapPermit(permitKey, {
            chainId: config.chainId,
            hookAddress: normalizedHooks,
            poolId: config.poolId,
            decisionIdHash: hashDecisionId(intent.decisionId),
            zeroForOne,
            maxAmountIn: amount,
            expiry: BigInt(deadlineSec),
          });
          hookData = permit.hookData;
          permits.set(intent.decisionId, {
            hookAddress: normalizedHooks,
            treasurySigner: permit.treasurySigner,
            decisionIdHash: permit.decisionIdHash,
            maxAmountIn: permit.maxAmountIn,
            expiresAt: permit.expiresAt,
          });
        }

        calldata = encodeUniswapV4ExactInputSingleCalldata({
          pool: config.pool,
          zeroForOne,
          amountIn: amount,
          amountOutMinimum: minOut,
          hookData,
          deadline: BigInt(deadlineSec),
        });

        await rpc('eth_call', [
          {
            from: payerAddress,
            to: routerAddress,
            value: '0x' + ethValue.toString(16),
            data: calldata,
          },
          'latest',
        ]);

        const [nonceRaw, gasPriceRaw] = await Promise.all([
          rpc('eth_getTransactionCount', [payerAddress, 'pending']),
          rpc('eth_gasPrice', []),
        ]);
        const nonce = Number(BigInt(hexString(nonceRaw, 'nonce')));
        const networkGasPrice = BigInt(hexString(gasPriceRaw, 'gasPrice'));
        const maxAllowableFeePerGas = maxGasFeeWei / gasLimit;
        if (maxAllowableFeePerGas <= 0n || networkGasPrice > maxAllowableFeePerGas) {
          return await abortReserved('SWAP_PRECHECK_FAILED');
        }
        const priorityFee = networkGasPrice / 5n > 100_000_000n ? networkGasPrice / 5n : 100_000_000n;
        const proposedMaxFee = networkGasPrice * 2n <= maxAllowableFeePerGas ? networkGasPrice * 2n : maxAllowableFeePerGas;
        const boundedPriority = priorityFee <= proposedMaxFee ? priorityFee : proposedMaxFee;

        const txObj = Transaction.from({
          type: 2,
          chainId: config.chainId,
          nonce,
          to: routerAddress,
          value: ethValue,
          data: calldata,
          gasLimit,
          maxFeePerGas: proposedMaxFee,
          maxPriorityFeePerGas: boundedPriority,
        });
        signedRawTx = await wallet.signTransaction(txObj);
        txHash = keccak256(signedRawTx);
      } catch {
        return await abortReserved('SWAP_PRECHECK_FAILED');
      }

      if (now().getTime() >= deadlineMs) {
        return await abortReserved('SWAP_DEADLINE_EXPIRED');
      }

      const stage = await treasury.stage(intentKey, txHash, paused());
      if (stage.status === 'PAUSED') {
        await treasury.releaseUnstaged(intentKey, now());
        return { status: 'FAILED', reason: 'OPERATOR_PAUSED' };
      }
      if (stage.status !== 'STAGED') {
        return verifySwap(intent);
      }

      const permitted = await treasury.signWhileAllowed(intentKey, txHash, paused, async (executor) => {
        if (now().getTime() >= deadlineMs) return 'DEADLINE_EXPIRED' as const;
        if (recheck !== undefined && !await recheck(executor)) return 'AUTHORIZATION_REVOKED' as const;
        return 'OK' as const;
      });
      if (permitted.status === 'NOT_PENDING') {
        return verifySwap(intent);
      }
      if (permitted.status === 'PAUSED') {
        await treasury.reconcile(intentKey, { status: 'FAILED', transactionId: txHash, actualFee: 0n, settledAt: now() });
        return { status: 'FAILED', reason: 'OPERATOR_PAUSED' };
      }
      if (permitted.signed !== 'OK') {
        await treasury.reconcile(intentKey, { status: 'FAILED', transactionId: txHash, actualFee: 0n, settledAt: now() });
        return {
          status: 'FAILED',
          reason: permitted.signed === 'DEADLINE_EXPIRED' ? 'SWAP_DEADLINE_EXPIRED' : 'X_AUTHORIZATION_REVOKED',
        };
      }

      try {
        await rpc('eth_sendRawTransaction', [signedRawTx]);
      } catch {
        // Staged txHash stays pending for idempotent lookup reconciliation.
      }

      const deadlinePollAt = Date.now() + receiptTimeoutMs;
      while (Date.now() <= deadlinePollAt) {
        try {
          const outcome = await settleFromReceipt(intent, txHash, amount);
          if (outcome.status !== 'UNKNOWN') {
            return outcome;
          }
        } catch {
          // Transient RPC polling error; retry until timeout.
        }
        await delay(receiptPollIntervalMs);
      }

      return { status: 'UNKNOWN' };
    },

    lookupSwap: verifySwap,

    close(): void {
      // Stateless JSON-RPC HTTP transport; no persistent sockets to close.
    },
  };
}

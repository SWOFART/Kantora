import {
  Client, ContractExecuteTransaction, Hbar, PrivateKey, TransactionId, TransferTransaction,
  type Transaction,
} from '@hiero-ledger/sdk';
import { getBytes, Interface } from 'ethers';
import { readDecimalBaseUnits, readPositiveBaseUnits } from '../../../../packages/contracts/src/canonical-json.mts';
import type { X402PaymentProof } from '../../../../packages/contracts/src/research-x402.mts';
import { normalizeHederaMirrorTxId, type HederaMirrorClient } from '../ingestion/live-fetchers.mts';
import type { HederaMirrorTransaction } from '../ingestion/wallet-activity.mts';
import type { PostgresTreasuryStore, TreasuryIntentKey } from '../persistence/postgres-treasury-store.mts';
import type { SqlQueryExecutor } from '../persistence/postgres-stores.mts';
import type { ResearchOrder, SwapIntent, SwapOutcome } from '../trader/paid-research-trader.mts';
import { createReadOnlyRpc } from '../trader/live-quotes.mts';
import type { TreasuryIntent } from '../treasury/reservations.mts';

const NETWORK = 'hedera-testnet';
const routerAbi = new Interface([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut)',
]);
const tokenAbi = new Interface(['function allowance(address owner,address spender) view returns (uint256)']);

export interface HederaTraderConfig {
  payer: string;
  payerEvmAddress: string;
  routerId: string;
  routerAddress: string;
  rpcUrl: string;
  researchRecipient: string;
  paymentAsset: string;
  paymentFeeBaseUnits: string;
  researchBudgetBaseUnits: string;
  swap: {
    poolAddress: string;
    inputAddress: string;
    outputAddress: string;
    inputTokenId: string;
    outputTokenId: string;
    feePips: number;
    maxFeeBaseUnits: string;
    gas: number;
  };
}

type PaymentLookup =
  | { status: 'UNKNOWN' }
  | { status: 'FAILED'; reason: 'RESEARCH_PAYMENT_FAILED' | 'RESEARCH_RESERVATION_REJECTED' | 'OPERATOR_PAUSED' }
  | { status: 'SETTLED'; proof: X402PaymentProof };

type Decline = 'AUTHORIZATION_REVOKED' | 'PRECHECK_FAILED' | 'DEADLINE_EXPIRED';
type Submission = 'PENDING' | 'REJECTED' | 'PAUSED' | 'FAILED' | Decline;

function readMirrorUnits(value: number | string | undefined): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?(?:0|[1-9]\d*)$/.test(value)) return BigInt(value);
  throw new TypeError('Mirror Node did not return exact base units');
}

function consensusTime(value: string): Date {
  const parsed = /^(\d+)\.(\d{1,9})$/.exec(value);
  if (parsed === null) throw new TypeError('Invalid Mirror Node consensus timestamp');
  return new Date(Number(parsed[1]) * 1000 + Number(parsed[2].padEnd(9, '0').slice(0, 3)));
}

function netTransfer(tx: HederaMirrorTransaction, account: string, asset: string): bigint {
  const transfers = asset === 'HBAR' ? tx.transfers ?? []
    : tx.token_transfers?.filter(({ token_id }) => token_id === asset) ?? [];
  return transfers.reduce((net, entry) => entry.account === account ? net + readMirrorUnits(entry.amount) : net, 0n);
}

export function createHederaTraderGateway(deps: {
  config: HederaTraderConfig;
  privateKey: string;
  treasury: PostgresTreasuryStore;
  mirror: HederaMirrorClient;
  paused: () => boolean;
  now: () => Date;
  fetchImpl?: typeof fetch;
}) {
  const { config, treasury, mirror, paused, now } = deps;
  const key = PrivateKey.fromStringDer(deps.privateKey);
  const client = Client.forTestnet().setOperator(config.payer, key);
  const rpc = createReadOnlyRpc(config.rpcUrl, deps.fetchImpl);
  const scope = { network: NETWORK, payer: config.payer };

  async function mirrorResult(transactionId: string, includeChildTokenTransfers = false): Promise<HederaMirrorTransaction | undefined> {
    const tx = await mirror.fetchTransactionById(transactionId, { includeChildTokenTransfers });
    if (tx === null || normalizeHederaMirrorTxId(tx.transaction_id) !== normalizeHederaMirrorTxId(transactionId)) {
      return undefined;
    }
    return tx;
  }

  async function submit(
    intent: TreasuryIntent,
    transactionId: string,
    deadline: number,
    make: () => Transaction,
    preflight?: () => Promise<boolean>,
    authorize?: (tx: SqlQueryExecutor) => Promise<boolean>,
  ): Promise<Submission> {
    if (paused()) return 'PAUSED';
    const cap = intent.operation === 'RESEARCH_PURCHASE' ? BigInt(config.researchBudgetBaseUnits) : undefined;
    const reservation = await treasury.reserve(intent, now(), cap);
    if (reservation.status === 'REJECTED') return 'REJECTED';
    if (reservation.reservation.status !== 'RESERVED') return 'PENDING';
    const stage = await treasury.stage(intent, transactionId, paused());
    if (stage.status === 'PAUSED') {
      await treasury.reconcile(intent, { status: 'FAILED', transactionId: null, actualFee: 0n, settledAt: now() });
      return 'PAUSED';
    }
    if (stage.status !== 'STAGED') return 'PENDING';
    let signed: Transaction | undefined;
    let decline: Decline | undefined;
    try {
      const preflightPassed = preflight === undefined || await preflight();
      const permitted = await treasury.signWhileAllowed(intent, transactionId, paused, async (executor) => {
        if (!preflightPassed) return 'PRECHECK_FAILED' as const;
        if (now().getTime() >= deadline) return 'DEADLINE_EXPIRED' as const;
        if (authorize !== undefined && !await authorize(executor)) return 'AUTHORIZATION_REVOKED' as const;
        const tx = make().setTransactionId(TransactionId.fromString(transactionId))
          .setRegenerateTransactionId(false).setMaxTransactionFee(Hbar.fromTinybars(String(intent.expectedFee)));
        return tx.freezeWith(client).sign(key);
      });
      if (permitted.status === 'NOT_PENDING') return 'PENDING';
      if (permitted.status === 'SIGNED') {
        if (typeof permitted.signed === 'string') decline = permitted.signed;
        else signed = permitted.signed;
      }
      if (permitted.status === 'PAUSED') {
        await treasury.reconcile(intent, { status: 'FAILED', transactionId, actualFee: 0n, settledAt: now() });
        return 'PAUSED';
      }
    } catch {
      // The signing callback only freezes and signs. No transaction has been sent.
    }
    if (signed === undefined || now().getTime() >= deadline) {
      await treasury.reconcile(intent, { status: 'FAILED', transactionId, actualFee: 0n, settledAt: now() });
      return decline ?? (now().getTime() >= deadline ? 'DEADLINE_EXPIRED' : 'FAILED');
    }
    try {
      await signed.execute(client);
    } catch {
      // A transport failure can follow submission. Only the original transaction can resolve the hold.
    }
    return 'PENDING';
  }

  const paymentKey = (order: ResearchOrder): TreasuryIntentKey => ({
    ...scope, operation: 'RESEARCH_PURCHASE', idempotencyKey: order.idempotencyKey,
  });
  const swapKey = (intent: SwapIntent): TreasuryIntentKey => ({
    ...scope, operation: 'SWAP', idempotencyKey: intent.decisionId,
  });

  async function verifyPayment(order: ResearchOrder): Promise<PaymentLookup> {
    const intent = paymentKey(order);
    const state = await treasury.read(intent);
    if (state === undefined || state.status === 'RESERVED') return { status: 'UNKNOWN' };
    if (state.status === 'FAILED') return { status: 'FAILED', reason: 'RESEARCH_PAYMENT_FAILED' };
    const tx = await mirrorResult(state.transactionId);
    if (tx === undefined) return { status: 'UNKNOWN' };
    const actualFee = readMirrorUnits(tx.charged_tx_fee);
    const settledAt = consensusTime(tx.consensus_timestamp);
    if (tx.result !== 'SUCCESS') {
      await treasury.reconcile(intent, { status: 'FAILED', transactionId: state.transactionId, settledAt, actualFee });
      return { status: 'FAILED', reason: 'RESEARCH_PAYMENT_FAILED' };
    }
    const expected = BigInt(order.offer.priceBaseUnits);
    const asset = order.offer.paymentAsset;
    const debit = -netTransfer(tx, config.payer, asset) - (asset === 'HBAR' ? actualFee : 0n);
    if (netTransfer(tx, order.offer.recipient, asset) !== expected || debit !== expected) return { status: 'UNKNOWN' };
    await treasury.reconcile(intent, {
      status: 'CONFIRMED', transactionId: state.transactionId, settledAt, actualFee, actualAmount: expected,
    });
    return { status: 'SETTLED', proof: {
      txId: state.transactionId, payer: config.payer, recipient: order.offer.recipient,
      asset, network: NETWORK, amountBaseUnits: order.offer.priceBaseUnits,
    } };
  }

  async function verifySwap(intent: SwapIntent): Promise<SwapOutcome> {
    const treasuryKey = swapKey(intent);
    const state = await treasury.read(treasuryKey);
    if (state === undefined || state.status === 'RESERVED') return { status: 'UNKNOWN' };
    if (state.status === 'FAILED') return { status: 'FAILED', reason: 'SWAP_FAILED' };
    if (state.transactionId !== intent.transactionId) return { status: 'UNKNOWN' };
    const tx = await mirrorResult(state.transactionId, true);
    if (tx === undefined) return { status: 'UNKNOWN' };
    const actualFee = readMirrorUnits(tx.charged_tx_fee);
    const settledAt = consensusTime(tx.consensus_timestamp);
    if (tx.result !== 'SUCCESS') {
      await treasury.reconcile(treasuryKey, { status: 'FAILED', transactionId: state.transactionId, settledAt, actualFee });
      return { status: 'FAILED', reason: 'SWAP_FAILED' };
    }
    const actualAmount = -netTransfer(tx, config.payer, config.swap.inputTokenId);
    const received = netTransfer(tx, config.payer, config.swap.outputTokenId);
    if (actualAmount <= 0n || actualAmount > state.intent.amount || received < BigInt(intent.minimumOutBaseUnits)) {
      return { status: 'UNKNOWN' };
    }
    await treasury.reconcile(treasuryKey, {
      status: 'CONFIRMED', transactionId: state.transactionId, settledAt, actualFee, actualAmount,
    });
    return { status: 'CONFIRMED', receipt: {
      transactionId: state.transactionId,
      settledAt: settledAt.toISOString(),
      actualInBaseUnits: String(actualAmount),
      actualOutBaseUnits: String(received),
      fee: { asset: 'HBAR', amountBaseUnits: String(actualFee) },
      evidenceUrl: `https://hashscan.io/testnet/transaction/${encodeURIComponent(normalizeHederaMirrorTxId(state.transactionId))}`,
    } };
  }

  function allocateTransactionId(): string {
    return TransactionId.generate(config.payer).toString();
  }

  return {
    allocateTransactionId,
    async paymentWasStaged(order: ResearchOrder): Promise<boolean> {
      const state = await treasury.read(paymentKey(order));
      return state !== undefined && state.status !== 'RESERVED';
    },
    async swapWasStaged(intent: SwapIntent): Promise<boolean> {
      const state = await treasury.read(swapKey(intent));
      return state !== undefined && state.status !== 'RESERVED';
    },
    async pay(order: ResearchOrder): Promise<PaymentLookup> {
      const { offer } = order;
      if (offer.network !== NETWORK || order.buyer !== config.payer || offer.recipient !== config.researchRecipient
        || offer.paymentAsset !== config.paymentAsset || offer.recipient === order.buyer) {
        return { status: 'FAILED', reason: 'RESEARCH_PAYMENT_FAILED' };
      }
      const amount = BigInt(readPositiveBaseUnits(offer.priceBaseUnits, 'payment price'));
      const status = await submit({
        ...paymentKey(order), payee: offer.recipient, asset: offer.paymentAsset, amount, feeAsset: 'HBAR',
        expectedFee: BigInt(readPositiveBaseUnits(config.paymentFeeBaseUnits, 'payment fee cap')),
      }, allocateTransactionId(), Date.parse(offer.expiresAt), () => {
        const tx = new TransferTransaction();
        return offer.paymentAsset === 'HBAR'
          ? tx.addHbarTransfer(config.payer, Hbar.fromTinybars(String(-amount)))
            .addHbarTransfer(offer.recipient, Hbar.fromTinybars(String(amount)))
          : tx.addTokenTransfer(offer.paymentAsset, config.payer, -amount)
            .addTokenTransfer(offer.paymentAsset, offer.recipient, amount);
      });
      if (status === 'PAUSED') return { status: 'FAILED', reason: 'OPERATOR_PAUSED' };
      if (status === 'REJECTED') return { status: 'FAILED', reason: 'RESEARCH_RESERVATION_REJECTED' };
      return status === 'PENDING' ? verifyPayment(order) : { status: 'FAILED', reason: 'RESEARCH_PAYMENT_FAILED' };
    },
    lookupPayment: verifyPayment,
    async swap(intent: SwapIntent, slotScope?: string, recheck?: (tx: SqlQueryExecutor) => Promise<boolean>): Promise<SwapOutcome> {
      const { route } = intent.quote;
      const swap = config.swap;
      if (route.network !== NETWORK || route.chainId !== 296 || route.poolId !== swap.poolAddress
        || route.input.address !== swap.inputAddress || route.output.address !== swap.outputAddress
        || intent.quote.fee.asset !== 'HBAR' || intent.quote.fee.amountBaseUnits !== swap.maxFeeBaseUnits) {
        return { status: 'FAILED', reason: 'SWAP_RESERVATION_REJECTED' };
      }
      const deadline = Math.floor(Date.parse(intent.deadline) / 1000) * 1000;
      if (!Number.isFinite(deadline) || deadline <= now().getTime()) {
        const reservationKey = swapKey(intent);
        let held = await treasury.read(reservationKey);
        if (held?.status === 'RESERVED') {
          await treasury.releaseUnstaged(reservationKey, now());
          held = await treasury.read(reservationKey);
        }
        if (held?.status === 'PENDING' || held?.status === 'CONFIRMED') return verifySwap(intent);
        return { status: 'FAILED', reason: 'SWAP_DEADLINE_EXPIRED' };
      }
      const amount = BigInt(readPositiveBaseUnits(intent.quote.amountInBaseUnits, 'swap input'));
      const minOut = BigInt(readPositiveBaseUnits(intent.minimumOutBaseUnits, 'swap minimum output'));
      const status = await submit({
        ...swapKey(intent), payee: config.routerId, asset: swap.inputTokenId, amount, feeAsset: 'HBAR',
        expectedFee: BigInt(readDecimalBaseUnits(swap.maxFeeBaseUnits, 'swap fee cap')), purchaseSlotScope: slotScope,
      }, intent.transactionId, deadline, () => new ContractExecuteTransaction()
        .setContractId(config.routerId).setGas(swap.gas)
        .setFunctionParameters(getBytes(routerAbi.encodeFunctionData('exactInputSingle', [[
          swap.inputAddress, swap.outputAddress, swap.feePips, config.payerEvmAddress,
          BigInt(Math.floor(deadline / 1000)), amount, minOut, 0,
        ]]))), async () => {
        const chain = await rpc('eth_chainId', []);
        if (typeof chain !== 'string' || BigInt(chain) !== 296n) return false;
        const data = tokenAbi.encodeFunctionData('allowance', [config.payerEvmAddress, config.routerAddress]);
        const raw = await rpc('eth_call', [{ to: swap.inputAddress, data }, 'latest']);
        if (typeof raw !== 'string') return false;
        const allowance: unknown = tokenAbi.decodeFunctionResult('allowance', raw)[0];
        return typeof allowance === 'bigint' && allowance >= amount;
      }, recheck);
      if (status === 'PAUSED') return { status: 'FAILED', reason: 'OPERATOR_PAUSED' };
      if (status === 'REJECTED') return { status: 'FAILED', reason: 'SWAP_RESERVATION_REJECTED' };
      if (status === 'AUTHORIZATION_REVOKED') return { status: 'FAILED', reason: 'X_AUTHORIZATION_REVOKED' };
      if (status === 'PRECHECK_FAILED') return { status: 'FAILED', reason: 'SWAP_PRECHECK_FAILED' };
      if (status === 'DEADLINE_EXPIRED') return { status: 'FAILED', reason: 'SWAP_DEADLINE_EXPIRED' };
      if (status === 'FAILED') return { status: 'FAILED', reason: 'SWAP_FAILED' };
      return verifySwap(intent);
    },
    lookupSwap: verifySwap,
    close: () => { client.close(); },
  };
}

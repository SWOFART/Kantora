import {
  normalizeChainAddress,
  readNonEmptyString,
} from '../../../../packages/contracts/src/canonical-json.mts';
import {
  parseResearchSignalOffer,
  parseX402PaymentProof,
  parseX402PaymentReceipt,
  type ResearchSignalOffer,
  type X402PaymentProof,
  type X402PaymentReceipt,
} from '../../../../packages/contracts/src/research-x402.mts';
import type { HederaMirrorClient } from '../ingestion/live-fetchers.mts';
import type { X402PaymentVerifier } from './x402-service.mts';

export class X402SettlementVerificationError extends Error {
  readonly code:
    | 'TX_NOT_FOUND'
    | 'TX_NOT_CONFIRMED'
    | 'INSUFFICIENT_PAYER_DEBIT'
    | 'INSUFFICIENT_RECIPIENT_CREDIT';

  constructor(
    code:
      | 'TX_NOT_FOUND'
      | 'TX_NOT_CONFIRMED'
      | 'INSUFFICIENT_PAYER_DEBIT'
      | 'INSUFFICIENT_RECIPIENT_CREDIT',
    message: string,
  ) {
    super(message);
    this.name = 'X402SettlementVerificationError';
    this.code = code;
  }
}

function consensusTimestampToIso(ts: string): string {
  const match = /^(\d+)\.(\d{1,9})$/.exec(ts);
  if (match === null) {
    throw new TypeError(`Invalid Hedera consensus_timestamp "${ts}"`);
  }
  const seconds = Number(match[1]);
  const millis = Math.floor(Number(match[2].padEnd(9, '0')) / 1_000_000);
  return new Date(seconds * 1000 + millis).toISOString();
}

export function createHederaMirrorX402Verifier(options: {
  mirrorClient: HederaMirrorClient;
  hbarAssetName?: string;
}): X402PaymentVerifier {
  const hbarAssetName = (options.hbarAssetName ?? 'HBAR').toUpperCase();

  return {
    async verifyAndSettle(
      proofInput: X402PaymentProof,
      offerInput: ResearchSignalOffer,
      idempotencyKeyInput: string,
    ): Promise<X402PaymentReceipt> {
      const proof = parseX402PaymentProof(proofInput);
      const offer = parseResearchSignalOffer(offerInput);
      const idempotencyKey = readNonEmptyString(idempotencyKeyInput, 'idempotencyKey');

      const tx = await options.mirrorClient.fetchTransactionById(proof.txId);
      if (tx === null) {
        throw new X402SettlementVerificationError(
          'TX_NOT_FOUND',
          `Hedera transaction "${proof.txId}" was not found on Mirror Node`,
        );
      }
      if (tx.result !== 'SUCCESS') {
        throw new X402SettlementVerificationError(
          'TX_NOT_CONFIRMED',
          `Hedera transaction "${proof.txId}" did not settle with SUCCESS (got ${tx.result})`,
        );
      }

      const payer = normalizeChainAddress(proof.payer);
      const recipient = normalizeChainAddress(offer.recipient);
      const requiredAmount = BigInt(offer.priceBaseUnits);
      const isNativeHbar = offer.paymentAsset.toUpperCase() === hbarAssetName;

      let payerNetDelta = 0n;
      let recipientNetDelta = 0n;

      if (isNativeHbar) {
        for (const transfer of tx.transfers ?? []) {
          const acct = normalizeChainAddress(transfer.account);
          const amount = BigInt(transfer.amount);
          if (acct === payer) {
            payerNetDelta += amount;
          } else if (acct === recipient) {
            recipientNetDelta += amount;
          }
        }
      } else {
        const expectedToken = normalizeChainAddress(offer.paymentAsset);
        for (const transfer of tx.token_transfers ?? []) {
          if (normalizeChainAddress(transfer.token_id) !== expectedToken) {
            continue;
          }
          const acct = normalizeChainAddress(transfer.account);
          const amount = BigInt(transfer.amount);
          if (acct === payer) {
            payerNetDelta += amount;
          } else if (acct === recipient) {
            recipientNetDelta += amount;
          }
        }
      }

      // Payer net outflow must be at least requiredAmount (payer may also pay HBAR fees on native transfers).
      if (-payerNetDelta < requiredAmount) {
        throw new X402SettlementVerificationError(
          'INSUFFICIENT_PAYER_DEBIT',
          `Payer "${payer}" debited ${(-payerNetDelta).toString()} base units, below required ${offer.priceBaseUnits}`,
        );
      }
      if (recipientNetDelta < requiredAmount) {
        throw new X402SettlementVerificationError(
          'INSUFFICIENT_RECIPIENT_CREDIT',
          `Recipient "${recipient}" received ${recipientNetDelta.toString()} base units, below required ${offer.priceBaseUnits}`,
        );
      }

      return parseX402PaymentReceipt({
        receiptId: `hedera-x402:${tx.transaction_id}`,
        idempotencyKey,
        buyer: payer,
        recipient,
        asset: offer.paymentAsset,
        amountBaseUnits: recipientNetDelta.toString(),
        network: offer.network,
        txId: tx.transaction_id,
        settledAt: consensusTimestampToIso(tx.consensus_timestamp),
        status: 'SETTLED',
      });
    },
  };
}

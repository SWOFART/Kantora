import { env, exit, stderr, stdout } from 'node:process';

import { buyResearchSignalWithX402 } from '../apps/server/src/research/x402-buyer-client.mts';

const apiBaseUrl = env.KANTORA_API_URL ?? 'https://kantora.ikodo.dev';
const offerId = env.OFFER_ID;
const buyerAccountId = env.HEDERA_BUYER_ACCOUNT_ID;
const buyerPrivateKey = env.HEDERA_BUYER_PRIVATE_KEY;
const idempotencyKey = env.IDEMPOTENCY_KEY;

if (!offerId || !buyerAccountId || !buyerPrivateKey) {
  stderr.write(
    [
      'Buy a signed Kantora Research signal using @x402/hedera and the Blocky402 facilitator.',
      'Required env vars:',
      '  OFFER_ID=offer:<event-id>',
      '  HEDERA_BUYER_ACCOUNT_ID=0.0.<account>',
      '  HEDERA_BUYER_PRIVATE_KEY=<ecdsa-hex-or-der-key>',
      'Optional:',
      '  KANTORA_API_URL=https://kantora.ikodo.dev',
      '  IDEMPOTENCY_KEY=<key>',
      '',
    ].join('\n'),
  );
  exit(1);
}

try {
  const result = await buyResearchSignalWithX402({
    apiBaseUrl,
    offerId,
    buyerAccountId,
    buyerPrivateKey,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });

  const txId = result.paymentResponse?.transaction ?? result.purchase.receipt.txId;
  const networkSegment =
    result.paymentRequirements.network === 'hedera:mainnet' ? 'mainnet' : 'testnet';
  const hashScanTx = txId.replace('@', '-').replace(/\.(?=\d+$)/, '-');

  stdout.write(
    `${JSON.stringify(
      {
        offerId: result.offerId,
        settledTransaction: txId,
        hashScanUrl: `https://hashscan.io/${networkSegment}/transaction/${encodeURIComponent(hashScanTx)}`,
        signalId: result.purchase.signal.payload.signalId,
        outcome: result.purchase.signal.payload.outcome,
        replayed: result.purchase.replayed,
        signatureValid: result.signalVerification.valid,
      },
      null,
      2,
    )}\n`,
  );

  if (!result.signalVerification.valid) {
    exit(2);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : 'x402 purchase failed';
  stderr.write(`${message}\n`);
  exit(1);
}

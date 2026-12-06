import { env, exit, stderr, stdout } from 'node:process';

import { buyResearchSignalWithX402 } from '../apps/server/src/research/x402-buyer-client.mts';

const apiBaseUrl = env.KANTORA_API_URL ?? 'https://kantora.kapustazh.dev';
const offerId = env.OFFER_ID;
const buyerAccountId = env.HEDERA_BUYER_ACCOUNT_ID;
const buyerPrivateKey = env.HEDERA_BUYER_PRIVATE_KEY;
const idempotencyKey = env.IDEMPOTENCY_KEY;
const maxPriceBaseUnits = env.X402_MAX_PRICE_BASE_UNITS;
const expectedRecipient = env.X402_EXPECTED_RECIPIENT;

if (!offerId || !buyerAccountId || !buyerPrivateKey) {
  stderr.write(
    [
      'Buy a signed Kantora Research signal using @x402/hedera and the x402 facilitator (https://x402.org/facilitator).',
      'Required env vars:',
      '  OFFER_ID=offer:<event-id>',
      '  HEDERA_BUYER_ACCOUNT_ID=0.0.<account>',
      '  HEDERA_BUYER_PRIVATE_KEY=<ecdsa-hex-or-der-key>',
      'Optional:',
      '  KANTORA_API_URL=https://kantora.kapustazh.dev',
      '  IDEMPOTENCY_KEY=<key>',
      '  X402_MAX_PRICE_BASE_UNITS=<integer>',
      '  X402_EXPECTED_RECIPIENT=<account-id>',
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
    ...(maxPriceBaseUnits ? { maxPriceBaseUnits } : {}),
    ...(expectedRecipient ? { expectedRecipient } : {}),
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
        signal: result.purchase.signal,
        receipt: result.purchase.receipt,
        verificationKey: result.purchase.verificationKey,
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

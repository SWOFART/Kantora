import { env, exit, stderr, stdout } from 'node:process';

import { labeledRhizoEvaluationSet } from '../apps/server/src/research/evaluation-dataset.mts';
import {
  DEFAULT_RHIZO_ENDPOINT_URL,
  DEFAULT_RHIZO_MODEL,
  createRhizoHttpProvider,
  evaluateLabeledEvents,
} from '../apps/server/src/research/rhizo-inference.mts';

const endpointUrl = env.RHIZO_ENDPOINT_URL?.trim() || DEFAULT_RHIZO_ENDPOINT_URL;
const model = env.RHIZO_MODEL?.trim() || DEFAULT_RHIZO_MODEL;
const network = env.RHIZO_NETWORK?.trim() || 'rhizo-testnet';
const apiKey = env.RHIZO_API_KEY?.trim();
const hederaAccountId = env.RHIZO_HEDERA_ACCOUNT_ID?.trim();
const hederaPrivateKey = env.RHIZO_HEDERA_PRIVATE_KEY?.trim();
const paymentNetwork = env.RHIZO_PAYMENT_NETWORK?.trim() || 'hedera:testnet';
const paymentAsset = env.RHIZO_PAYMENT_ASSET?.trim() || 'HBAR';
const maxPaymentBaseUnits = env.RHIZO_MAX_REQUEST_COST_BASE_UNITS?.trim();
const useJsonResponseFormat = env.RHIZO_JSON_RESPONSE_FORMAT?.trim().toLowerCase() !== 'false';
const costAsset = env.RHIZO_COST_ASSET?.trim() || paymentAsset;
const defaultCostBaseUnits = env.RHIZO_DEFAULT_COST_BASE_UNITS?.trim() || '0';

const hasHederaPayer = Boolean(hederaAccountId) && Boolean(hederaPrivateKey);
const hasHalfHederaPayer = Boolean(hederaAccountId) !== Boolean(hederaPrivateKey);
const usesDefaultRhizoHost = endpointUrl.includes('api.rhizo.reza.dev');

if (hasHalfHederaPayer || (usesDefaultRhizoHost && !hasHederaPayer && !apiKey)) {
  stderr.write(
    [
      'Rhizo testnet inference (https://api.rhizo.reza.dev) settles per request via Hedera x402 (no API key).',
      'Provide a funded Hedera Testnet account (free testnet HBAR from https://portal.hedera.com/):',
      '',
      '  RHIZO_HEDERA_ACCOUNT_ID=0.0.<account> \\',
      '  RHIZO_HEDERA_PRIVATE_KEY=<ecdsa-hex-or-der-key> \\',
      '  [RHIZO_MODEL=nvidia/nemotron-3-super-120b] \\',
      '  [RHIZO_PAYMENT_ASSET=HBAR|0.0.429274] \\',
      '  [RHIZO_MAX_REQUEST_COST_BASE_UNITS=20000000] \\',
      '  [RHIZO_JSON_RESPONSE_FORMAT=true|false] \\',
      '  node scripts/rhizo-eval.mjs',
      '',
    ].join('\n'),
  );
  exit(1);
}

try {
  const provider = createRhizoHttpProvider({
    endpointUrl,
    model,
    network,
    costAsset,
    defaultCostBaseUnits,
    useJsonResponseFormat,
    ...(apiKey ? { apiKey } : {}),
    ...(hasHederaPayer
      ? {
          x402Payment: {
            hederaAccountId,
            hederaPrivateKey,
            network: paymentNetwork,
            preferredAsset: paymentAsset,
            ...(maxPaymentBaseUnits ? { maxPaymentBaseUnits } : {}),
          },
        }
      : {}),
  });
  const report = await evaluateLabeledEvents(labeledRhizoEvaluationSet, provider);
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : 'Rhizo evaluation failed';
  stderr.write(`${message}\n`);
  exit(1);
}

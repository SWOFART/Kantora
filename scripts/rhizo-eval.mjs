import { env, exit, stderr, stdout } from 'node:process';

import { labeledRhizoEvaluationSet } from '../apps/server/src/research/evaluation-dataset.mts';
import {
  createRhizoHttpProvider,
  evaluateLabeledEvents,
} from '../apps/server/src/research/rhizo-inference.mts';

const endpointUrl = env.RHIZO_ENDPOINT_URL;
const model = env.RHIZO_MODEL;
const network = env.RHIZO_NETWORK ?? 'rhizo-testnet';
const apiKey = env.RHIZO_API_KEY;
const costAsset = env.RHIZO_COST_ASSET ?? 'USDC';
const defaultCostBaseUnits = env.RHIZO_DEFAULT_COST_BASE_UNITS ?? '1000';

if (!endpointUrl || !model) {
  stderr.write(
    [
      'RHIZO_ENDPOINT_URL and RHIZO_MODEL are required to run the live Rhizo evaluation (#14).',
      'Usage:',
      '  RHIZO_ENDPOINT_URL=https://... RHIZO_MODEL=<model> [RHIZO_API_KEY=<key>] node scripts/rhizo-eval.mjs',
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
    ...(apiKey ? { apiKey } : {}),
  });
  const report = await evaluateLabeledEvents(labeledRhizoEvaluationSet, provider);
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : 'Rhizo evaluation failed';
  stderr.write(`${message}\n`);
  exit(1);
}

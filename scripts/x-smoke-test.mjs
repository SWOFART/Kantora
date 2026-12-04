import { env, exit, stderr, stdout } from 'node:process';

import {
  X_API_REQUIRED_PERMISSIONS,
  runXHandleSmokeTest,
} from '../apps/server/src/ingestion/x-client.mts';

const bearerToken = env.X_BEARER_TOKEN;
const handle = env.X_HANDLE ?? 'hedera';

if (!bearerToken) {
  stderr.write(
    [
      'X_BEARER_TOKEN is not set.',
      'Required X API v2 permissions:',
      ...X_API_REQUIRED_PERMISSIONS.map((entry) => `  - ${entry}`),
      'Usage: X_BEARER_TOKEN=<token> X_HANDLE=<handle> node scripts/x-smoke-test.mjs',
      '',
    ].join('\n'),
  );
  exit(1);
}

try {
  const result = await runXHandleSmokeTest({ handle, bearerToken });
  stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : 'X smoke test failed';
  stderr.write(`${message}\n`);
  exit(1);
}

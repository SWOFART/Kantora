import { execFileSync } from 'node:child_process';
import { env, exit, stdout } from 'node:process';

import { runPersonBAcceptanceChecks } from '../apps/server/src/research/acceptance-runner.mts';

let commit = env.GIT_COMMIT ?? 'unknown';
if (commit === 'unknown') {
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    commit = 'unknown';
  }
}

const report = await runPersonBAcceptanceChecks({
  environment: env.KANTORA_ENV ?? 'local-fixture',
  commit,
});

stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.allPassed) {
  exit(1);
}

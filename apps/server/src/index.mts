import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadServerConfig } from './config.mts';
import { createDbPool } from './db/pool.mts';
import { createKantoraHttpServer } from './http.mts';
import { createKantoraWorker } from './worker.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(CURRENT_DIR, '..', '..', '..');

async function start(): Promise<void> {
  const config = loadServerConfig(REPO_ROOT);
  const pool = createDbPool(config.databaseUrl);
  const worker = createKantoraWorker({
    pool,
    manifest: config.hederaManifest,
    pollIntervalMs: config.workerPollIntervalMs,
    operatorPaused: config.operatorPaused,
  });

  const server = createKantoraHttpServer({
    pool,
    worker,
    manifest: config.hederaManifest,
    stagingUrl: config.publicStagingUrl,
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(config.port, config.host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  worker.start();

  console.log(
    JSON.stringify({
      event: 'kantora_server_started',
      host: config.host,
      port: config.port,
      stagingUrl: config.publicStagingUrl,
      hederaNetwork: config.hederaManifest.network,
      chainId: config.hederaManifest.chainId,
      accountsProvisioned: config.hederaManifest.accountsProvisioned,
    }),
  );

  const shutdown = (signal: string): void => {
    console.log(JSON.stringify({ event: 'kantora_server_stopping', signal }));
    worker.stop();
    server.close(() => {
      void pool.end().finally(() => {
        process.exit(0);
      });
    });
  };

  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
}

start().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ event: 'kantora_server_boot_failed', error: message }));
  process.exitCode = 1;
});

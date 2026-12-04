import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { createDbPool } from './pool.mts';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(CURRENT_DIR, 'migrations');

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function runMigrations(pool: Pool): Promise<MigrationResult> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  const existing = await pool.query<{ version: string }>('SELECT version FROM schema_migrations');
  const appliedSet = new Set(existing.rows.map((row) => row.version));

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    if (appliedSet.has(file)) {
      skipped.push(file);
      continue;
    }

    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING', [
        file,
      ]);
      await client.query('COMMIT');
      applied.push(file);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  return { applied, skipped };
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required to run migrations');
  }
  const pool = createDbPool(databaseUrl);
  try {
    const result = await runMigrations(pool);
    console.log(
      JSON.stringify({
        event: 'migrations_complete',
        applied: result.applied,
        skipped: result.skipped,
      }),
    );
  } finally {
    await pool.end();
  }
}

const isEntrypoint = process.argv[1] === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: 'migrations_failed', error: message }));
    process.exitCode = 1;
  });
}

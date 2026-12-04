import { Pool } from 'pg';

export function createDbPool(databaseUrl: string): Pool {
  return new Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function checkDatabaseHealth(pool: Pool): Promise<{
  connected: boolean;
  latencyMs: number;
  appliedMigrations: number;
  error?: string;
}> {
  const started = Date.now();
  try {
    await pool.query('SELECT 1');
    let appliedMigrations = 0;
    try {
      const result = await pool.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM schema_migrations',
      );
      appliedMigrations = Number.parseInt(result.rows[0]?.count ?? '0', 10);
    } catch {
      appliedMigrations = 0;
    }
    return {
      connected: true,
      latencyMs: Date.now() - started,
      appliedMigrations,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'database_check_failed';
    return {
      connected: false,
      latencyMs: Date.now() - started,
      appliedMigrations: 0,
      error: message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-url]'),
    };
  }
}

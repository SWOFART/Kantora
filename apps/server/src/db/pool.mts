import { Pool } from 'pg';
import type {
  SqlQueryExecutor,
  SqlQueryResult,
  TransactionalSqlClient,
} from '../persistence/postgres-stores.mts';

export function createDbPool(databaseUrl: string): Pool {
  return new Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function createPgTransactionalClient(pool: Pool): TransactionalSqlClient {
  return {
    async query<Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<Row>> {
      const result = await pool.query(sql, params ? [...params] : undefined);
      return { rows: result.rows as Row[] };
    },
    async withTransaction<T>(fn: (tx: SqlQueryExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      const txExecutor: SqlQueryExecutor = {
        async query<Row = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<SqlQueryResult<Row>> {
          const result = await client.query(sql, params ? [...params] : undefined);
          return { rows: result.rows as Row[] };
        },
      };
      try {
        await client.query('BEGIN');
        const value = await fn(txExecutor);
        await client.query('COMMIT');
        return value;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve original error if rollback also fails on a broken connection.
        }
        throw error;
      } finally {
        client.release();
      }
    },
  };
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

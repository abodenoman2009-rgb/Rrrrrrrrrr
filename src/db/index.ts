import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

function resolveSslConfig(connectionString: string): PoolConfig['ssl'] {
  const mode = (process.env['PGSSLMODE'] || '').trim().toLowerCase();
  if (mode === 'disable') return false;
  if (process.env['PGSSLROOTCERT']) {
    return { rejectUnauthorized: true, ca: process.env['PGSSLROOTCERT'] };
  }

  try {
    const parsed = new URL(connectionString);
    const sslParam = parsed.searchParams.get('sslmode')?.toLowerCase();
    if (sslParam === 'disable') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      (host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.endsWith('.railway.internal')) &&
      sslParam !== 'require' &&
      mode !== 'require'
    ) {
      return false;
    }
  } catch {
    // Fall back to TLS with managed cloud certs
  }

  return { rejectUnauthorized: false };
}

function buildPoolConfig(): PoolConfig {
  const sqlHost = process.env['SQL_HOST'];
  const databaseUrl = process.env['DATABASE_URL'];

  if (sqlHost) {
    return {
      host: sqlHost,
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    };
  }

  if (databaseUrl) {
    return {
      connectionString: databaseUrl,
      ssl: resolveSslConfig(databaseUrl),
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    };
  }

  return {
    host: 'localhost',
    user: 'postgres',
    database: 'robo_baby_ai',
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  };
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildPoolConfig());

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle PostgreSQL pool client:', err);
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db = drizzle(pool, { schema });

export function getDatabaseConnectionMode(): 'cloudsql_unix_socket' | 'database_url' | 'local_fallback' {
  if (process.env['SQL_HOST']) return 'cloudsql_unix_socket';
  if (process.env['DATABASE_URL']) return 'database_url';
  return 'local_fallback';
}

export async function checkDatabaseHealth(): Promise<{
  connected: boolean;
  latencyMs: number;
  mode: string;
  error?: string;
}> {
  const started = Date.now();
  const mode = getDatabaseConnectionMode();
  try {
    await pool.query('SELECT 1');
    return {
      connected: true,
      latencyMs: Date.now() - started,
      mode,
    };
  } catch (err) {
    return {
      connected: false,
      latencyMs: Date.now() - started,
      mode,
      error: err instanceof Error ? err.message : 'Database connection check failed',
    };
  }
}

export async function closePool(): Promise<void> {
  if (global._postgresPool) {
    await global._postgresPool.end();
    global._postgresPool = undefined;
  }
}

import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

export interface DbClient {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<T>>;
  transaction?<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
}

export function createPool(connectionString: string): Pool {
  const needsSsl =
    connectionString.includes('supabase.co') ||
    connectionString.includes('supabase.com') ||
    connectionString.includes('sslmode=require');

  return new Pool({
    connectionString,
    max: 30,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function runInTransaction<T>(
  db: DbClient,
  fn: (tx: DbClient) => Promise<T>,
): Promise<T> {
  if (db instanceof Pool) {
    return withTransaction(db, (client) => fn(client));
  }
  if (db.transaction) {
    return db.transaction(fn);
  }
  return fn(db);
}

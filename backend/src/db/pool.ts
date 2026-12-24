import { Pool, types } from 'pg';

// Return DATE columns (e.g. dob) as 'YYYY-MM-DD' strings. The pg default turns them into
// JS Dates at local midnight, which shifts the day when serialised to JSON in UTC.
types.setTypeParser(1082, (v: string) => v);
import { env } from '../config/env';
import { connectionConfig } from './connection';

export const pool = new Pool({
  ...connectionConfig(env.DATABASE_URL, env.DATABASE_CA_CERT),
  max: env.DATABASE_POOL_SIZE,
  idleTimeoutMillis: 30000,
});
// Without a listener, an idle connection dropped by the server would crash the process.
pool.on('error', (err) => console.error('Database connection error:', err.message));

export async function connectDatabase(): Promise<void> {
  await pool.query('SELECT 1');
}

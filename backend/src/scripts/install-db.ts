/**
 * Installs or updates the portal's tables on a hosted Postgres such as Supabase.
 * Everything goes into the private schema "tms", which Supabase's Data API does not publish.
 * The API then connects as "tms_api", a role that owns nothing and cannot change the audit log.
 * Safe to run again after pulling changes. Runs in one transaction: all or nothing.
 *
 *   ADMIN_DATABASE_URL   the owner's connection string (Supabase: the "postgres" user)
 *   API_DB_PASSWORD      password for tms_api; required the first time, changes it if given later
 *   DATABASE_CA_CERT     the server's CA certificate (required for Supabase)
 *
 *   npm run build && npm run install-db
 */
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { Client } from 'pg';
import { connectionConfig, isSupabaseHost } from '../db/connection';

dotenv.config();

const SQL_DIR = path.resolve(__dirname, '../../../database');
const readSql = (name: string) => fs.readFileSync(path.join(SQL_DIR, name), 'utf8');

async function main() {
  const url = process.env.ADMIN_DATABASE_URL;
  const apiPassword = process.env.API_DB_PASSWORD || '';
  const ca = process.env.DATABASE_CA_CERT;
  if (!url) throw new Error('Set ADMIN_DATABASE_URL to the database owner\'s connection string');
  if (isSupabaseHost(url) && !ca) throw new Error('Set DATABASE_CA_CERT: Supabase must be reached over a verified, encrypted connection');
  if (apiPassword && apiPassword.length < 24) throw new Error('API_DB_PASSWORD must be at least 24 characters');

  const client = new Client(connectionConfig(url, ca));
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rowCount: roleExists } = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'tms_api'`);
    if (!roleExists && !apiPassword) throw new Error('Set API_DB_PASSWORD for the first install');

    await client.query('CREATE SCHEMA IF NOT EXISTS tms');
    await client.query('SET LOCAL search_path = tms');
    await client.query(readSql('schema.sql'));
    await client.query(readSql('production_seed.sql'));

    if (!roleExists) await client.query('CREATE ROLE tms_api LOGIN');
    if (apiPassword) {
      const { rows } = await client.query(`SELECT format('ALTER ROLE tms_api PASSWORD %L', $1::text) AS sql`, [apiPassword]);
      await client.query(rows[0].sql);
    }
    await client.query('ALTER ROLE tms_api SET search_path = tms');
    await client.query(readSql('access.sql'));
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
  console.log('Portal tables are installed in schema "tms". Point DATABASE_URL at the tms_api role.');
}

main().catch((err) => {
  console.error('Install failed, nothing was changed:', err.message);
  process.exitCode = 1;
});

/**
 * Makes Supabase start the reminder and clean-up job every 15 minutes (pg_cron calls the Edge
 * Function through pg_net). Run once after the function is deployed; safe to run again.
 *
 *   ADMIN_DATABASE_URL, DATABASE_CA_CERT   as for install-db
 *   API_URL       https://PROJECT-REF.supabase.co/functions/v1
 *   CRON_SECRET   the same value the function has. It is kept in Supabase Vault, not in the schedule.
 *
 *   npm run schedule-jobs              (add -- --check to try it without saving anything)
 */
import dotenv from 'dotenv';
import { Client } from 'pg';
import { connectionConfig } from '../db/connection';

dotenv.config();

async function main() {
  const { ADMIN_DATABASE_URL: url, DATABASE_CA_CERT: ca, API_URL: apiUrl = '', CRON_SECRET: secret = '' } = process.env;
  const checkOnly = process.argv.includes('--check');
  if (!url || !ca) throw new Error('Set ADMIN_DATABASE_URL and DATABASE_CA_CERT');
  if (!/^https:\/\/[a-z0-9.-]+\/functions\/v1$/.test(apiUrl)) throw new Error('API_URL must look like https://PROJECT-REF.supabase.co/functions/v1');
  if (secret.length < 32) throw new Error('CRON_SECRET must be at least 32 characters');

  const client = new Client(connectionConfig(url, ca));
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_cron');
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_net');
    const { rows } = await client.query(`SELECT id FROM vault.secrets WHERE name = 'tms_cron_secret'`);
    if (rows[0]) await client.query('SELECT vault.update_secret($1, $2)', [rows[0].id, secret]);
    else await client.query(`SELECT vault.create_secret($1, 'tms_cron_secret', 'Starts the portal reminder job')`, [secret]);
    // apiUrl was checked above, so it cannot break out of the quotes.
    await client.query(`SELECT cron.schedule('tms-portal-jobs', '*/15 * * * *', $1)`, [
      `SELECT net.http_post(
         url := '${apiUrl}/api/v1/internal/run-jobs',
         headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret',
           (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'tms_cron_secret')),
         body := '{}'::jsonb,
         timeout_milliseconds := 60000)`,
    ]);
    await client.query(checkOnly ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
  console.log(checkOnly ? 'Check passed. Nothing was saved.' : 'Reminders will run every 15 minutes.');
}

main().catch((err) => {
  console.error('Not scheduled, nothing was changed:', err.message);
  process.exitCode = 1;
});

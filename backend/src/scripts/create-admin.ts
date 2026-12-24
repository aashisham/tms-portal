/**
 * Creates the first admin account on a new installation. Doctors are then added in the portal.
 *
 *   NEW_PASSWORD='...' npm run create-admin -- admin@example.com
 */
import { z } from 'zod';
import { pool } from '../db/pool';
import { hashPassword } from '../services/password';

async function main() {
  const email = z.string().trim().toLowerCase().email('Usage: NEW_PASSWORD=... create-admin <email>').max(254).safeParse(process.argv[2]);
  if (!email.success) throw new Error(email.error.issues[0].message);
  const password = process.env.NEW_PASSWORD || '';
  if (password.length < 12) throw new Error('NEW_PASSWORD must be at least 12 characters');

  const hash = await hashPassword(password);
  const { rowCount } = await pool.query(
    `INSERT INTO users (login_id, password_hash, role) VALUES ($1, $2, 'SUPER_ADMIN') ON CONFLICT (login_id) DO NOTHING`,
    [email.data, hash]
  );
  if (!rowCount) throw new Error(`${email.data} already exists. Use set-password to change its password.`);
  console.log(`Admin account created for ${email.data}`);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

/**
 * Sets (or resets) the password of an existing staff account.
 * The seed data ships with placeholder hashes, so nobody can sign in until this is run.
 *
 *   docker compose exec -e NEW_PASSWORD='...' backend node dist/scripts/set-password.js admin@clinic-demo.test
 *   (or locally)  NEW_PASSWORD='...' npm run set-password -- admin@clinic-demo.test
 */
import { pool } from '../db/pool';
import { hashPassword } from '../services/password';

async function main() {
  const loginId = process.argv[2];
  const password = process.env.NEW_PASSWORD || '';
  if (!loginId) throw new Error('Usage: NEW_PASSWORD=... set-password <loginId>');
  if (password.length < 12) throw new Error('NEW_PASSWORD must be at least 12 characters');

  const hash = await hashPassword(password);
  const { rowCount } = await pool.query(
    `UPDATE users SET password_hash = $1, failed_attempts = 0, locked_until = NULL, updated_at = NOW()
      WHERE login_id = $2`,
    [hash, loginId]
  );
  if (!rowCount) throw new Error(`No user with login_id ${loginId}`);
  await pool.query(
    `UPDATE auth_sessions s SET revoked_at = NOW(), revoked_reason = 'Password reset (CLI)'
       FROM users u WHERE u.id = s.user_id AND u.login_id = $1 AND s.revoked_at IS NULL`,
    [loginId]
  );
  console.log(`Password updated for ${loginId}`);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

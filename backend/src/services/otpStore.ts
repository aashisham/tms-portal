import { pool } from '../db/pool';

/**
 * One-time codes and request limits, kept in Postgres. Every step is a single
 * statement, so parallel requests cannot get extra guesses or use one code twice.
 */

/** Adds one to a counter that resets after `windowSeconds`, and returns the new count. */
export async function hitCounter(key: string, windowSeconds: number): Promise<number> {
  return (await hitWindow(key, windowSeconds)).count;
}

/** As hitCounter, and also returns when the counter resets. */
export async function hitWindow(key: string, windowSeconds: number): Promise<{ count: number; expiresAt: Date }> {
  const { rows } = await pool.query(
    `INSERT INTO request_counters AS c (key, count, expires_at)
     VALUES ($1, 1, NOW() + make_interval(secs => $2))
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN c.expires_at <= NOW() THEN 1 ELSE c.count + 1 END,
       expires_at = CASE WHEN c.expires_at <= NOW() THEN EXCLUDED.expires_at ELSE c.expires_at END
     RETURNING count, expires_at`,
    [key, windowSeconds]
  );
  return { count: rows[0].count, expiresAt: rows[0].expires_at };
}

export async function undoHit(key: string): Promise<void> {
  await pool.query('UPDATE request_counters SET count = GREATEST(count - 1, 0) WHERE key = $1', [key]);
}

/** Clears out expired codes and counters. Run on the reminder schedule. */
export async function purgeExpired(): Promise<void> {
  await pool.query('DELETE FROM otp_codes WHERE expires_at <= NOW()');
  await pool.query('DELETE FROM request_counters WHERE expires_at <= NOW()');
}

/** Stores a new code, replacing any earlier one. */
export async function saveOtp(patientPublicId: string, codeHash: string, ttlSeconds: number): Promise<void> {
  await pool.query(
    `INSERT INTO otp_codes (patient_public_id, code_hash, attempts, expires_at)
     VALUES ($1, $2, 0, NOW() + make_interval(secs => $3))
     ON CONFLICT (patient_public_id) DO UPDATE SET
       code_hash = EXCLUDED.code_hash, attempts = 0, expires_at = EXCLUDED.expires_at`,
    [patientPublicId, codeHash, ttlSeconds]
  );
}

/** Counts one guess and returns the stored hash, or null if there is no valid code. */
export async function recordOtpAttempt(patientPublicId: string): Promise<{ codeHash: string; attempts: number } | null> {
  const { rows } = await pool.query(
    `UPDATE otp_codes SET attempts = attempts + 1
      WHERE patient_public_id = $1 AND expires_at > NOW()
      RETURNING code_hash, attempts`,
    [patientPublicId]
  );
  return rows[0] ? { codeHash: rows[0].code_hash, attempts: rows[0].attempts } : null;
}

/** Deletes the code. Returns true only for the one request that actually removed it. */
export async function consumeOtp(patientPublicId: string, codeHash: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    'DELETE FROM otp_codes WHERE patient_public_id = $1 AND code_hash = $2',
    [patientPublicId, codeHash]
  );
  return rowCount === 1;
}

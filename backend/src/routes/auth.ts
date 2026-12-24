import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { pool } from '../db/pool';
import { hashToken, requireAuth } from '../middleware/auth';
import { hashIp, writeAuditLog } from '../services/audit';
import { consumeOtp, hitCounter, recordOtpAttempt, saveOtp } from '../services/otpStore';
import { DUMMY_HASH, hashPassword, verifyPassword } from '../services/password';
import { rateLimiter, refundHit } from '../services/rateLimiter';
import { messagesGoToLog, sendApprovedWhatsAppTemplate } from '../services/whatsapp';

export const authRouter = Router();

const SESSION_COOKIE = 'tms_session';
const cookieOptions = () => ({
  httpOnly: true,
  // HTTPS-only everywhere except local development.
  secure: env.NODE_ENV === 'production' || env.NODE_ENV === 'staging',
  sameSite: 'strict' as const,
  path: '/',
});

function hashOtp(code: string): string {
  return crypto.createHmac('sha256', env.OTP_PEPPER).update(code).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// Per-IP limits on top of the per-account lockout and per-patient OTP limits, so one
// client can't spray passwords across many accounts or trigger WhatsApp messages in bulk.
// Successful sign-ins are given back below, so only failed ones count.
const loginLimiter = rateLimiter('login', {
  windowMs: 15 * 60_000, limit: 20,
  message: { error: 'Too many sign-in attempts from this connection. Please wait 15 minutes.' },
});
const otpLimiter = rateLimiter('otp', {
  windowMs: 15 * 60_000, limit: 15,
  message: { error: 'Too many verification attempts from this connection. Please wait 15 minutes.' },
});
authRouter.use('/login', loginLimiter);
authRouter.use('/otp', otpLimiter);

const LoginSchema = z.object({
  loginId: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(256),
});

authRouter.post('/login', async (req, res, next) => {
  try {
    const { loginId, password } = LoginSchema.parse(req.body);
    const { rows } = await pool.query(
      `SELECT u.id, u.password_hash, u.role, u.is_active, u.locked_until,
              p.portal_enabled, p.patient_public_id
         FROM users u
         LEFT JOIN patient_accounts p ON p.user_id = u.id
        WHERE u.login_id = $1`,
      [loginId]
    );
    const user = rows[0];
    if (!user || !user.is_active) {
      // Spend comparable time to a real check so response timing does not reveal valid login IDs.
      await verifyPassword(DUMMY_HASH, password);
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      return res.status(423).json({ error: 'Account temporarily locked' });
    }

    const ok = await verifyPassword(user.password_hash, password);
    if (!ok) {
      await pool.query(
        `UPDATE users SET failed_attempts = failed_attempts + 1,
          locked_until = CASE WHEN failed_attempts + 1 >= 5 THEN NOW() + INTERVAL '15 minutes' ELSE locked_until END
         WHERE id = $1`,
        [user.id]
      );
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Only reveal the portal-disabled state to someone who knows the password.
    if (user.role === 'PATIENT' && !user.portal_enabled) {
      await writeAuditLog({
        actorUserId: user.id, actorName: loginId, actorRole: 'PATIENT',
        action: 'LOGIN_BLOCKED_REVOKED', resourceType: 'PATIENT',
        resourceId: user.patient_public_id || user.id,
        detail: 'Blocked login attempt while portal access is OFF.', ip: req.ip,
      });
      return res.status(403).json({ error: 'Portal access disabled by clinic' });
    }

    await pool.query('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = $1', [user.id]);
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + env.SESSION_TTL_SECONDS * 1000);
    await pool.query(
      `INSERT INTO auth_sessions (user_id, token_hash, ip_hash, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [user.id, hashToken(rawToken), hashIp(req.ip), String(req.headers['user-agent'] || '').slice(0, 512), expiresAt]
    );

    await refundHit('login', req);
    res.cookie(SESSION_COOKIE, rawToken, { ...cookieOptions(), expires: expiresAt });
    await writeAuditLog({
      actorUserId: user.id, actorName: loginId, actorRole: user.role,
      action: 'LOGIN_SUCCESS', resourceType: 'USER', resourceId: user.id,
      detail: 'Authenticated session established.', ip: req.ip,
    });
    res.json({ ok: true, role: user.role });
  } catch (err) {
    next(err);
  }
});

// Logout works even if the session is already revoked/expired, so the cookie is always cleared.
authRouter.post('/logout', async (req, res, next) => {
  try {
    const rawToken = req.cookies?.[SESSION_COOKIE];
    if (rawToken) {
      const { rows } = await pool.query(
        `UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = 'User logout'
          WHERE token_hash = $1 AND revoked_at IS NULL RETURNING user_id`,
        [hashToken(rawToken)]
      );
      if (rows[0]) {
        await writeAuditLog({
          actorUserId: rows[0].user_id, actorName: 'USER', actorRole: 'USER',
          action: 'LOGOUT', resourceType: 'USER', resourceId: rows[0].user_id,
          detail: 'User signed out.', ip: req.ip,
        });
      }
    }
    res.clearCookie(SESSION_COOKIE, cookieOptions());
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

const GENERIC_OTP_RESPONSE = {
  ok: true,
  message: 'If this patient ID is eligible, a verification code has been sent via WhatsApp.',
  expiresInSeconds: env.OTP_TTL_SECONDS,
};

authRouter.post('/otp/send', async (req, res, next) => {
  try {
    const { patientPublicId } = z.object({ patientPublicId: z.string().trim().min(4).max(32) }).parse(req.body);
    const count = await hitCounter(`otp_rate:${patientPublicId}`, 900);
    if (count > 3) return res.status(429).json({ error: 'Rate limit exceeded (max 3 OTP requests per 15 min)' });
    // Daily cap as well: each code allows 5 guesses, so this bounds guesses per patient to 50 a day.
    const daily = await hitCounter(`otp_daily:${patientPublicId}`, 86_400);
    if (daily > 10) return res.status(429).json({ error: 'Too many verification codes requested today. Please contact the clinic.' });

    const { rows } = await pool.query(
      `SELECT whatsapp, patient_public_id FROM patient_accounts
        WHERE patient_public_id = $1 AND portal_enabled = TRUE AND whatsapp_consent = TRUE`,
      [patientPublicId]
    );
    // Same response whether or not the ID exists, so patient IDs cannot be enumerated.
    if (!rows[0]) {
      if (messagesGoToLog()) {
        console.info(`[whatsapp:mock] no code sent for ${JSON.stringify(patientPublicId)}: unknown patient ID, no WhatsApp consent, or portal access is off`);
      }
      return res.json(GENERIC_OTP_RESPONSE);
    }

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    await saveOtp(patientPublicId, hashOtp(code), env.OTP_TTL_SECONDS);

    await sendApprovedWhatsAppTemplate({
      to: rows[0].whatsapp,
      patientPublicId,
      templateName: 'portal_verification_code',
      parameters: [code],
      bodyPreview: 'Your verification code is ••••••. It expires in 5 minutes. Do not share this code.',
    });

    await writeAuditLog({
      actorName: 'SYSTEM', actorRole: 'SYSTEM', action: 'OTP_SENT',
      resourceType: 'PATIENT', resourceId: patientPublicId,
      detail: 'Single-use 5-min WhatsApp OTP dispatched.', ip: req.ip,
    });
    res.json(GENERIC_OTP_RESPONSE);
  } catch (err) {
    next(err);
  }
});

authRouter.post('/otp/verify', async (req, res, next) => {
  try {
    const { patientPublicId, code, newPassword } = z.object({
      patientPublicId: z.string().trim().min(4).max(32),
      code: z.string().regex(/^\d{6}$/, 'Code must be 6 digits'),
      newPassword: z.string().min(12).max(256),
    }).parse(req.body);

    const stored = await recordOtpAttempt(patientPublicId);
    if (!stored) {
      return res.status(400).json({ error: 'Invalid or expired OTP' });
    }
    if (stored.attempts > 5) {
      await consumeOtp(patientPublicId, stored.codeHash);
      return res.status(429).json({ error: 'Max OTP attempts exceeded. Code invalidated.' });
    }
    if (!safeEqualHex(stored.codeHash, hashOtp(code))) {
      return res.status(400).json({ error: 'Invalid or expired OTP' });
    }

    // Single-use: only the request that actually deletes the code may continue.
    if (!(await consumeOtp(patientPublicId, stored.codeHash))) {
      return res.status(400).json({ error: 'Invalid or expired OTP' });
    }

    const passwordHash = await hashPassword(newPassword);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: pRows } = await client.query(
        `SELECT id, user_id, patient_public_id, portal_enabled FROM patient_accounts
          WHERE patient_public_id = $1 FOR UPDATE`,
        [patientPublicId]
      );
      const patient = pRows[0];
      if (!patient || !patient.portal_enabled) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Portal access is not available for this patient' });
      }

      if (patient.user_id) {
        await client.query(
          `UPDATE users SET password_hash = $1, failed_attempts = 0, locked_until = NULL, updated_at = NOW()
            WHERE id = $2`,
          [passwordHash, patient.user_id]
        );
        // Credential reset: kill every existing session for this account.
        await client.query(
          `UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = 'Password reset via OTP'
            WHERE user_id = $1 AND revoked_at IS NULL`,
          [patient.user_id]
        );
      } else {
        const { rows: uRows } = await client.query(
          `INSERT INTO users (login_id, password_hash, role) VALUES ($1, $2, 'PATIENT') RETURNING id`,
          [patientPublicId, passwordHash]
        );
        await client.query('UPDATE patient_accounts SET user_id = $1, updated_at = NOW() WHERE id = $2', [uRows[0].id, patient.id]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    await writeAuditLog({
      actorName: patientPublicId, actorRole: 'PATIENT', action: 'OTP_VERIFIED_CREDENTIALS_SET',
      resourceType: 'PATIENT', resourceId: patientPublicId,
      detail: 'Single-use OTP verified and password established.', ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

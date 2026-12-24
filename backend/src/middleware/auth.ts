import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';

export interface AuthUser {
  id: string;
  role: 'SUPER_ADMIN' | 'DOCTOR' | 'PATIENT';
  name: string;
  doctorId?: string;
  patientId?: string;
  patientPublicId?: string;
  regNo?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const rawToken = req.cookies?.tms_session;
    if (!rawToken) return res.status(401).json({ error: 'Authentication required' });

    const { rows } = await pool.query(
      `SELECT u.id, u.role, u.is_active,
              d.id AS doctor_id, d.full_name AS doctor_name, d.medical_reg_no,
              p.id AS patient_id, p.full_name AS patient_name,
              p.patient_public_id, p.portal_enabled
         FROM auth_sessions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN doctor_profiles d ON d.user_id = u.id
         LEFT JOIN patient_accounts p ON p.user_id = u.id
        WHERE s.token_hash = $1
          AND s.revoked_at IS NULL
          AND s.expires_at > NOW()`,
      [hashToken(rawToken)]
    );

    const row = rows[0];
    if (!row || !row.is_active) {
      return res.status(401).json({ error: 'Session invalid or expired' });
    }
    if (row.role === 'PATIENT' && !row.portal_enabled) {
      return res.status(403).json({ error: 'Portal access has been disabled by your clinic' });
    }
    if (row.role === 'DOCTOR' && !row.doctor_id) {
      return res.status(403).json({ error: 'Doctor account has no clinical profile' });
    }
    if (row.role === 'PATIENT' && !row.patient_id) {
      return res.status(403).json({ error: 'Patient account is not linked to a patient record' });
    }

    req.user = {
      id: row.id,
      role: row.role,
      name: row.doctor_name || row.patient_name || 'Super Admin',
      doctorId: row.doctor_id || undefined,
      patientId: row.patient_id || undefined,
      patientPublicId: row.patient_public_id || undefined,
      regNo: row.medical_reg_no || undefined,
    };
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRoles(...roles: Array<'SUPER_ADMIN' | 'DOCTOR' | 'PATIENT'>) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient role permissions' });
    }
    next();
  };
}

/** Validates a UUID route parameter; a ZodError becomes a 400 in the error handler. */
export function uuidParam(value: unknown): string {
  return z.guid().parse(value);
}

export async function assertDoctorAssigned(doctorId: string, patientId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM patient_doctor_assignments
      WHERE doctor_id = $1 AND patient_id = $2 AND unassigned_at IS NULL`,
    [doctorId, patientId]
  );
  return (rowCount || 0) > 0;
}

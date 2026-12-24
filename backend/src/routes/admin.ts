import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { hashPassword } from '../services/password';
import { requireAuth, requireRoles, uuidParam } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { runAppointmentReminders } from '../services/reminders';
import {
  BOOKING_SERVICES, bookingSettingsSchema, clinicDateOf, defaultBookingSettings, getAvailability,
  getBookingSettings, isValidSlot, saveBookingSettings,
} from '../services/booking';
import { env } from '../config/env';

export const adminRouter = Router();
adminRouter.use(requireAuth, requireRoles('SUPER_ADMIN'));

adminRouter.get('/stats', async (_req, res, next) => {
  try {
    const [p, d, a, l] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS count FROM patient_accounts'),
      pool.query('SELECT COUNT(*)::int AS count FROM doctor_profiles'),
      pool.query("SELECT COUNT(*)::int AS count FROM safety_alerts WHERE status != 'ACTION_RECORDED'"),
      pool.query('SELECT COUNT(*)::int AS count FROM audit_logs'),
    ]);
    res.json({
      totalPatients: p.rows[0].count,
      totalDoctors: d.rows[0].count,
      openSafetyAlerts: a.rows[0].count,
      auditEvents: l.rows[0].count,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/doctors', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT d.id, d.full_name, d.medical_reg_no, d.specialization, d.email, d.phone, d.status, u.mfa_enabled,
              (SELECT COUNT(*)::int FROM patient_doctor_assignments a WHERE a.doctor_id = d.id AND a.unassigned_at IS NULL) AS patient_count
         FROM doctor_profiles d JOIN users u ON u.id = d.user_id
        ORDER BY d.full_name`
    );
    res.json({ doctors: rows });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/audit-logs', async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 200');
    res.json({ auditLogs: rows });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/whatsapp-logs', async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM message_logs ORDER BY created_at DESC LIMIT 200');
    res.json({ logs: rows });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/doctors', async (req, res, next) => {
  try {
    const body = z.object({
      fullName: z.string().trim().min(3).max(200),
      email: z.string().trim().toLowerCase().email().max(254),
      medicalRegNo: z.string().trim().min(2).max(50),
      specialization: z.string().trim().min(2).max(200),
      phone: z.string().trim().max(30).optional(),
      password: z.string().min(12).max(256),
    }).parse(req.body);
    const hash = await hashPassword(body.password);
    const client = await pool.connect();
    let doctor: any;
    try {
      await client.query('BEGIN');
      const { rows: u } = await client.query(
        `INSERT INTO users (login_id, password_hash, role) VALUES ($1, $2, 'DOCTOR') RETURNING id`,
        [body.email, hash]
      );
      const { rows: d } = await client.query(
        `INSERT INTO doctor_profiles (user_id, full_name, medical_reg_no, specialization, email, phone)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, full_name, medical_reg_no, specialization, email, phone, status`,
        [u[0].id, body.fullName, body.medicalRegNo, body.specialization, body.email, body.phone || null]
      );
      doctor = d[0];
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'DOCTOR_ACCOUNT_CREATED', resourceType: 'DOCTOR', resourceId: doctor.medical_reg_no,
      detail: `Created doctor account for ${doctor.full_name}.`, ip: req.ip,
    });
    res.status(201).json({ doctor });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Doctor–patient assignments
// ---------------------------------------------------------------------------

// Patients with their active doctors (no clinical content: admin needs identity + assignment only).
adminRouter.get('/patients', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.patient_public_id, p.full_name, p.status, p.portal_enabled, p.created_at,
              COALESCE((SELECT json_agg(json_build_object('doctorId', d.id, 'name', d.full_name, 'isPrimary', a.is_primary, 'assignedAt', a.assigned_at)
                                        ORDER BY a.is_primary DESC, a.assigned_at)
                          FROM patient_doctor_assignments a JOIN doctor_profiles d ON d.id = a.doctor_id
                         WHERE a.patient_id = p.id AND a.unassigned_at IS NULL), '[]'::json) AS doctors
         FROM patient_accounts p
        ORDER BY p.created_at DESC`
    );
    res.json({ patients: rows });
  } catch (err) {
    next(err);
  }
});

async function assignmentLabels(client: any, patientId: string, doctorId: string) {
  const { rows } = await client.query(
    `SELECT (SELECT patient_public_id FROM patient_accounts WHERE id = $1) AS public_id,
            (SELECT full_name FROM doctor_profiles WHERE id = $2) AS doctor_name`,
    [patientId, doctorId]
  );
  return rows[0] as { public_id: string | null; doctor_name: string | null };
}

adminRouter.post('/assignments', async (req, res, next) => {
  try {
    const body = z.object({ patientId: z.guid(), doctorId: z.guid(), isPrimary: z.boolean().default(false) }).parse(req.body);
    const client = await pool.connect();
    let labels: { public_id: string | null; doctor_name: string | null };
    try {
      await client.query('BEGIN');
      labels = await assignmentLabels(client, body.patientId, body.doctorId);
      if (!labels.public_id || !labels.doctor_name) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Patient or doctor not found' });
      }
      await client.query('SELECT id FROM patient_accounts WHERE id = $1 FOR UPDATE', [body.patientId]);
      const { rows: active } = await client.query(
        `SELECT doctor_id FROM patient_doctor_assignments WHERE patient_id = $1 AND unassigned_at IS NULL`,
        [body.patientId]
      );
      if (active.some((r: any) => r.doctor_id === body.doctorId)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This doctor is already assigned to the patient' });
      }
      // The first doctor is always primary; a new primary demotes the old one.
      const makePrimary = body.isPrimary || active.length === 0;
      if (makePrimary) {
        await client.query(
          `UPDATE patient_doctor_assignments SET is_primary = FALSE WHERE patient_id = $1 AND unassigned_at IS NULL`,
          [body.patientId]
        );
      }
      await client.query(
        `INSERT INTO patient_doctor_assignments (patient_id, doctor_id, is_primary, assigned_by) VALUES ($1,$2,$3,$4)`,
        [body.patientId, body.doctorId, makePrimary, req.user!.id]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'DOCTOR_ASSIGNED', resourceType: 'PATIENT', resourceId: labels.public_id!,
      detail: `${labels.doctor_name} assigned${body.isPrimary ? ' as primary doctor' : ''}.`, ip: req.ip,
    });
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/assignments/primary', async (req, res, next) => {
  try {
    const body = z.object({ patientId: z.guid(), doctorId: z.guid() }).parse(req.body);
    const client = await pool.connect();
    let labels: { public_id: string | null; doctor_name: string | null };
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(
        `SELECT 1 FROM patient_doctor_assignments WHERE patient_id = $1 AND doctor_id = $2 AND unassigned_at IS NULL FOR UPDATE`,
        [body.patientId, body.doctorId]
      );
      if (!rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Doctor is not assigned to this patient' });
      }
      await client.query(
        `UPDATE patient_doctor_assignments SET is_primary = (doctor_id = $2) WHERE patient_id = $1 AND unassigned_at IS NULL`,
        [body.patientId, body.doctorId]
      );
      labels = await assignmentLabels(client, body.patientId, body.doctorId);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'PRIMARY_DOCTOR_CHANGED', resourceType: 'PATIENT', resourceId: labels.public_id!,
      detail: `${labels.doctor_name} is now the primary doctor.`, ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/assignments/:patientId/:doctorId', async (req, res, next) => {
  try {
    const patientId = uuidParam(req.params.patientId);
    const doctorId = uuidParam(req.params.doctorId);
    const client = await pool.connect();
    let labels: { public_id: string | null; doctor_name: string | null };
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM patient_accounts WHERE id = $1 FOR UPDATE', [patientId]);
      const { rows: active } = await client.query(
        `SELECT doctor_id, is_primary FROM patient_doctor_assignments
          WHERE patient_id = $1 AND unassigned_at IS NULL ORDER BY assigned_at`,
        [patientId]
      );
      const target = active.find((r: any) => r.doctor_id === doctorId);
      if (!target) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'No active assignment' });
      }
      // A patient must never be left without a responsible doctor (safety alerts route to them).
      if (active.length === 1) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Assign another doctor before removing the only one' });
      }
      await client.query(
        `UPDATE patient_doctor_assignments SET unassigned_at = NOW(), is_primary = FALSE
          WHERE patient_id = $1 AND doctor_id = $2 AND unassigned_at IS NULL`,
        [patientId, doctorId]
      );
      if (target.is_primary) {
        const successor = active.find((r: any) => r.doctor_id !== doctorId);
        await client.query(
          `UPDATE patient_doctor_assignments SET is_primary = TRUE
            WHERE patient_id = $1 AND doctor_id = $2 AND unassigned_at IS NULL`,
          [patientId, successor.doctor_id]
        );
        // Open alerts follow the patient to the new primary doctor.
        await client.query(
          `UPDATE safety_alerts SET assigned_doctor_id = $3
            WHERE patient_id = $1 AND assigned_doctor_id = $2 AND status NOT IN ('ACTION_RECORDED', 'CLOSED')`,
          [patientId, doctorId, successor.doctor_id]
        );
      }
      labels = await assignmentLabels(client, patientId, doctorId);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'DOCTOR_UNASSIGNED', resourceType: 'PATIENT', resourceId: labels.public_id!,
      detail: `${labels.doctor_name} unassigned.`, ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Run the WhatsApp reminder job now (normally runs on a timer).
adminRouter.post('/reminders/run', async (req, res, next) => {
  try {
    const result = await runAppointmentReminders();
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'REMINDERS_RUN_MANUALLY', resourceType: 'SYSTEM', resourceId: 'REMINDERS',
      detail: `Sent ${result.sent}, skipped ${result.skipped}.`, ip: req.ip,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Online booking slots (website "Book now" widget)
// ---------------------------------------------------------------------------

async function bookingSettingsPayload() {
  const [settings, meta, pending] = await Promise.all([
    getBookingSettings(pool, true),
    pool.query(
      `SELECT bs.updated_at, COALESCE(dp.full_name, u.login_id) AS updated_by
         FROM booking_settings bs LEFT JOIN users u ON u.id = bs.updated_by
         LEFT JOIN doctor_profiles dp ON dp.user_id = u.id WHERE bs.id = 1`
    ),
    pool.query(
      `SELECT reference, full_name, preferred_start FROM booking_requests
        WHERE status = 'PENDING' AND preferred_start > NOW() ORDER BY preferred_start`
    ),
  ]);
  // Pending requests whose time no longer fits the hours (e.g. after closing a day). Ignores min-notice.
  const relaxed = { ...settings, onlineBookingEnabled: true, minNoticeHours: 0, horizonDays: 3650 };
  const outsideHours = pending.rows
    .filter((r: any) => !isValidSlot(new Date(r.preferred_start), relaxed))
    .map((r: any) => ({ reference: r.reference, name: r.full_name, at: r.preferred_start }));
  return {
    settings,
    defaults: defaultBookingSettings(),
    timezone: env.CLINIC_TIMEZONE,
    services: BOOKING_SERVICES.map(({ id, label }) => ({ id, label })),
    updatedAt: meta.rows[0]?.updated_at || null,
    updatedBy: meta.rows[0]?.updated_by || null,
    pendingOutsideHours: outsideHours,
  };
}

adminRouter.get('/booking-settings', async (_req, res, next) => {
  try {
    res.json(await bookingSettingsPayload());
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/booking-settings', async (req, res, next) => {
  try {
    const body = bookingSettingsSchema.parse(req.body);
    const before = await getBookingSettings(pool, true);
    await saveBookingSettings(pool, body, req.user!.id);
    const changed = (Object.keys(body) as (keyof typeof body)[])
      .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(body[k]));
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'BOOKING_SETTINGS_UPDATED', resourceType: 'BOOKING_SETTINGS', resourceId: 'online-booking',
      detail: changed.length ? `Changed: ${changed.join(', ')}` : 'Saved without changes', ip: req.ip,
    });
    res.json(await bookingSettingsPayload());
  } catch (err) {
    next(err);
  }
});

/** Preview of the slots patients would see for a week, using unsaved settings. Read-only. */
adminRouter.post('/booking-settings/preview', async (req, res, next) => {
  try {
    const q = z.object({
      settings: bookingSettingsSchema,
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }).parse(req.body);
    const days = await getAvailability(q.from || clinicDateOf(new Date()), 7, { ...q.settings, onlineBookingEnabled: true });
    res.json({ days });
  } catch (err) {
    next(err);
  }
});

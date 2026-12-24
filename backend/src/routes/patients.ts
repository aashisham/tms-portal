import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { assertDoctorAssigned, requireAuth, requireRoles, uuidParam } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { AUTHOR_NAME_SQL, createTreatmentPlan, loadPatientDetail, registerPatient } from '../services/patientData';
import { ProtocolPace } from '../services/protocols';
import { sendAppointmentConfirmation } from '../services/reminders';

export const patientsRouter = Router();
patientsRouter.use(requireAuth);


patientsRouter.get('/', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.patient_public_id, p.full_name, p.dob, p.gender, p.whatsapp_consent, p.status,
              p.portal_enabled, p.portal_toggle_reason, p.portal_toggled_at, p.created_at,
              dx.label AS current_diagnosis_label, dx.code AS current_diagnosis_code, dx.version_no AS diagnosis_version,
              tp.coil, tp.protocol_pace, tp.protocol_summary, tp.planned_frequency, tp.planned_session_count, tp.indication,
              (SELECT COUNT(*)::int FROM tms_sessions s WHERE s.patient_id = p.id AND s.status = 'COMPLETED') AS completed_count,
              (SELECT MIN(s.planned_at) FROM tms_sessions s WHERE s.patient_id = p.id AND s.status = 'SCHEDULED') AS next_appointment
         FROM patient_accounts p
         JOIN patient_doctor_assignments pda ON pda.patient_id = p.id AND pda.unassigned_at IS NULL
         LEFT JOIN LATERAL (
           SELECT label, code, version_no FROM diagnosis_versions
            WHERE patient_id = p.id ORDER BY version_no DESC LIMIT 1
         ) dx ON TRUE
         LEFT JOIN LATERAL (
           SELECT coil, protocol_pace, protocol_summary, planned_frequency, planned_session_count, indication FROM treatment_plans
            WHERE patient_id = p.id ORDER BY created_at DESC LIMIT 1
         ) tp ON TRUE
        WHERE pda.doctor_id = $1
        ORDER BY p.created_at DESC`,
      [req.user!.doctorId]
    );
    res.json({ patients: rows });
  } catch (err) {
    next(err);
  }
});

patientsRouter.post('/', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const body = z.object({
      fullName: z.string().trim().min(2).max(200),
      dob: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'dob must be YYYY-MM-DD')
        .refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v) <= new Date(), 'dob must be a valid past date'),
      gender: z.string().trim().max(40).optional(),
      mobile: z.string().trim().regex(/^\+?[0-9\- ]{6,20}$/, 'Invalid mobile number'),
      whatsapp: z.string().trim().regex(/^\+?[0-9\- ]{6,20}$/, 'Invalid WhatsApp number'),
      // Consent must be captured explicitly; it is never assumed.
      whatsappConsent: z.boolean(),
      diagnosisLabel: z.string().trim().min(2).max(200),
      diagnosisCode: z.string().trim().min(1).max(20),
      protocolPace: z.enum(['normal', 'rapid']).default('normal'),
      firstAppointmentAt: z.string().datetime({ offset: true }).optional(),
    }).parse(req.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { patient, entry, selected } = await registerPatient(client, {
        ...body, doctorId: req.user!.doctorId!, authorUserId: req.user!.id,
      });
      const publicId = patient.patient_public_id;
      await client.query('COMMIT');

      await writeAuditLog({
        actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
        action: 'PATIENT_REGISTERED', resourceType: 'PATIENT', resourceId: publicId,
        detail: `Enrolled with ${entry.coil} Coil (${body.protocolPace}) protocol.`, ip: req.ip,
      });
      if (body.firstAppointmentAt) await sendAppointmentConfirmation(patient.id, body.firstAppointmentAt);
      res.status(201).json({ patient, coil: entry.coil, protocol: selected });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Doctor-controlled ON/OFF Portal Access Switch with instant session revocation
patientsRouter.post('/:id/portal-access', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const patientId = uuidParam(req.params.id);
    const assigned = await assertDoctorAssigned(req.user!.doctorId!, patientId);
    if (!assigned) return res.status(403).json({ error: 'Not assigned to this patient' });

    const { enabled, reason } = z.object({ enabled: z.boolean(), reason: z.string().trim().min(3).max(500) }).parse(req.body);

    // Flag change and session revocation must succeed or fail together.
    const client = await pool.connect();
    let patient: { user_id: string | null; patient_public_id: string } | undefined;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE patient_accounts
            SET portal_enabled = $1, portal_toggle_reason = $2, portal_toggled_by = $3, portal_toggled_at = NOW(), updated_at = NOW()
          WHERE id = $4 RETURNING user_id, patient_public_id`,
        [enabled, reason, req.user!.id, patientId]
      );
      patient = rows[0];
      if (patient && !enabled && patient.user_id) {
        await client.query(
          `UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = $1 WHERE user_id = $2 AND revoked_at IS NULL`,
          [`Portal disabled: ${reason}`, patient.user_id]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    if (!patient) return res.status(404).json({ error: 'Patient not found' });

    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: enabled ? 'PORTAL_ACCESS_ENABLED' : 'PORTAL_ACCESS_DISABLED',
      resourceType: 'PATIENT', resourceId: patient.patient_public_id,
      detail: `Reason: ${reason}`, ip: req.ip,
    });
    res.json({ ok: true, enabled });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Doctor clinical-record endpoints. Every route checks the doctor is assigned.
// ---------------------------------------------------------------------------

async function assignedPatientOr403(req: any, res: any): Promise<string | null> {
  const patientId = uuidParam(req.params.id);
  const ok = await assertDoctorAssigned(req.user!.doctorId!, patientId);
  if (!ok) {
    res.status(403).json({ error: 'Not assigned to this patient' });
    return null;
  }
  return patientId;
}

function audit(req: any, action: string, resourceId: string, detail: string) {
  return writeAuditLog({
    actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
    action, resourceType: 'PATIENT', resourceId, detail, ip: req.ip,
  });
}

async function publicIdOf(patientId: string): Promise<string> {
  const { rows } = await pool.query('SELECT patient_public_id FROM patient_accounts WHERE id = $1', [patientId]);
  return rows[0]?.patient_public_id || patientId;
}

patientsRouter.get('/:id', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const patientId = await assignedPatientOr403(req, res);
    if (!patientId) return;
    const detail = await loadPatientDetail(patientId, { forPatient: false });
    if (!detail) return res.status(404).json({ error: 'Patient not found' });
    await audit(req, 'CLINICAL_RECORD_VIEWED', detail.patient.patient_public_id, 'Opened individual clinical chart.');
    res.json(detail);
  } catch (err) {
    next(err);
  }
});

// Amend diagnosis: adds a new version (history is never overwritten) and re-plans the coil.
patientsRouter.post('/:id/diagnoses', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const patientId = await assignedPatientOr403(req, res);
    if (!patientId) return;
    const body = z.object({
      code: z.string().trim().min(1).max(20),
      label: z.string().trim().min(2).max(200),
      reason: z.string().trim().min(3).max(1000),
    }).parse(req.body);

    const client = await pool.connect();
    let version = 0;
    let coil = '';
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM patient_accounts WHERE id = $1 FOR UPDATE', [patientId]);
      const { rows: prev } = await client.query(
        `SELECT id, version_no FROM diagnosis_versions WHERE patient_id = $1 ORDER BY version_no DESC LIMIT 1`,
        [patientId]
      );
      const { rows: plan } = await client.query(
        `SELECT protocol_pace FROM treatment_plans WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [patientId]
      );
      version = (prev[0]?.version_no || 0) + 1;
      await client.query('UPDATE diagnosis_versions SET is_current = FALSE WHERE patient_id = $1', [patientId]);
      const { rows: dx } = await client.query(
        `INSERT INTO diagnosis_versions (patient_id, version_no, code, label, amended_from_id, amendment_reason, authored_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [patientId, version, body.code, body.label, prev[0]?.id || null, body.reason, req.user!.id]
      );
      const planned = await createTreatmentPlan(client, {
        patientId, diagnosisVersionId: dx[0].id, diagnosisText: `${body.label} ${body.code}`,
        indication: body.label, pace: (plan[0]?.protocol_pace || 'normal') as ProtocolPace, authorUserId: req.user!.id,
      });
      coil = planned.entry.coil;
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'DIAGNOSIS_AMENDED', await publicIdOf(patientId), `Version v${version} added (${coil} coil). Reason: ${body.reason}`);
    res.status(201).json({ ok: true, version, coil });
  } catch (err) {
    next(err);
  }
});

// Switch normal / rapid protocol: new plan version based on the current diagnosis.
patientsRouter.post('/:id/protocol', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const patientId = await assignedPatientOr403(req, res);
    if (!patientId) return;
    const { pace } = z.object({ pace: z.enum(['normal', 'rapid']) }).parse(req.body);
    const client = await pool.connect();
    let planned: any;
    try {
      await client.query('BEGIN');
      const { rows: dx } = await client.query(
        `SELECT id, code, label FROM diagnosis_versions WHERE patient_id = $1 ORDER BY version_no DESC LIMIT 1`,
        [patientId]
      );
      if (!dx[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Patient has no diagnosis on record' });
      }
      planned = await createTreatmentPlan(client, {
        patientId, diagnosisVersionId: dx[0].id, diagnosisText: `${dx[0].label} ${dx[0].code}`,
        indication: dx[0].label, pace, authorUserId: req.user!.id,
      });
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'PROTOCOL_UPDATED', await publicIdOf(patientId), `Switched to ${planned.entry.coil} ${pace.toUpperCase()} protocol (${planned.selected.plannedSessions} sessions).`);
    res.json({ ok: true, coil: planned.entry.coil, protocol: planned.selected });
  } catch (err) {
    next(err);
  }
});

// Book the next TMS session.
patientsRouter.post('/:id/sessions', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const patientId = await assignedPatientOr403(req, res);
    if (!patientId) return;
    const { plannedAt } = z.object({ plannedAt: z.string().datetime({ offset: true }) }).parse(req.body);
    const client = await pool.connect();
    let sessionNumber = 0;
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM patient_accounts WHERE id = $1 FOR UPDATE', [patientId]);
      const { rows: plan } = await client.query(
        `SELECT id, coil, protocol_summary FROM treatment_plans WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [patientId]
      );
      const { rows: mx } = await client.query(
        'SELECT COALESCE(MAX(session_number), 0) AS n FROM tms_sessions WHERE patient_id = $1',
        [patientId]
      );
      sessionNumber = Number(mx[0].n) + 1;
      await client.query(
        `INSERT INTO tms_sessions (treatment_plan_id, patient_id, session_number, planned_at, treating_doctor_id, coil_snapshot, protocol_snapshot, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [plan[0]?.id || null, patientId, sessionNumber, plannedAt, req.user!.doctorId, plan[0]?.coil || null, plan[0]?.protocol_summary || 'Protocol pending', req.user!.id]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'SESSION_SCHEDULED', await publicIdOf(patientId), `Session #${sessionNumber} booked.`);
    await sendAppointmentConfirmation(patientId, plannedAt);
    res.status(201).json({ ok: true, sessionNumber });
  } catch (err) {
    next(err);
  }
});

// Record a completed session (completes the scheduled one with that number, if any).
patientsRouter.post('/:id/sessions/record', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const patientId = await assignedPatientOr403(req, res);
    if (!patientId) return;
    const body = z.object({
      sessionNumber: z.coerce.number().int().positive(),
      discomfort: z.coerce.number().int().min(0).max(10),
      params: z.string().trim().max(500).default(''),
      observations: z.string().trim().min(2).max(5000),
    }).parse(req.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: existing } = await client.query(
        `SELECT id, status FROM tms_sessions WHERE patient_id = $1 AND session_number = $2 FOR UPDATE`,
        [patientId, body.sessionNumber]
      );
      if (existing.some((r: any) => r.status === 'COMPLETED')) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Session #${body.sessionNumber} is already recorded as completed` });
      }
      const scheduled = existing.find((r: any) => r.status === 'SCHEDULED' || r.status === 'POSTPONED');
      if (scheduled) {
        await client.query(
          `UPDATE tms_sessions SET status = 'COMPLETED', actual_at = NOW(), treating_doctor_id = $2,
                  parameters_json = $3, discomfort_score = $4, doctor_observations = $5, updated_by = $6
            WHERE id = $1`,
          [scheduled.id, req.user!.doctorId, JSON.stringify({ params: body.params }), body.discomfort, body.observations, req.user!.id]
        );
      } else {
        const { rows: plan } = await client.query(
          `SELECT id, coil, protocol_summary FROM treatment_plans WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [patientId]
        );
        await client.query(
          `INSERT INTO tms_sessions (treatment_plan_id, patient_id, session_number, planned_at, actual_at, treating_doctor_id,
                                     coil_snapshot, protocol_snapshot, parameters_json, discomfort_score, doctor_observations, status, updated_by)
           VALUES ($1,$2,$3,NOW(),NOW(),$4,$5,$6,$7,$8,$9,'COMPLETED',$10)`,
          [plan[0]?.id || null, patientId, body.sessionNumber, req.user!.doctorId, plan[0]?.coil || null, plan[0]?.protocol_summary || 'Protocol pending',
           JSON.stringify({ params: body.params }), body.discomfort, body.observations, req.user!.id]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'SESSION_COMPLETED', `${await publicIdOf(patientId)} / #${body.sessionNumber}`, `Confirmed completed by ${req.user!.name}.`);
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

patientsRouter.post('/:id/notes', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const patientId = await assignedPatientOr403(req, res);
    if (!patientId) return;
    const { text } = z.object({ text: z.string().trim().min(2).max(10000) }).parse(req.body);
    const { rows } = await pool.query(
      `INSERT INTO clinical_notes (patient_id, authored_by, note_text) VALUES ($1,$2,$3)
       RETURNING id, note_text, created_at, ${AUTHOR_NAME_SQL('authored_by')} AS author_name`,
      [patientId, req.user!.id, text]
    );
    await audit(req, 'CLINICAL_NOTE_ADDED', await publicIdOf(patientId), 'Attributed internal note saved (hidden from patient portal).');
    res.status(201).json({ note: rows[0] });
  } catch (err) {
    next(err);
  }
});

// Records that a summary was exported/printed (the PDF itself is produced by the browser).
patientsRouter.post('/:id/export-audit', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const patientId = await assignedPatientOr403(req, res);
    if (!patientId) return;
    await audit(req, 'REPORT_PDF_EXPORTED', await publicIdOf(patientId), `Clinical summary exported by ${req.user!.name}.`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { requireAuth, requireRoles } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { loadPatientDetail, primaryDoctorFor } from '../services/patientData';
import { runExecutableScoringCode } from '../services/scoring';

/** Patient self-service portal. A patient can only ever reach their own record. */
export const portalRouter = Router();
portalRouter.use(requireAuth, requireRoles('PATIENT'));

function audit(req: any, action: string, detail: string) {
  return writeAuditLog({
    actorUserId: req.user!.id, actorName: req.user!.name, actorRole: 'PATIENT',
    action, resourceType: 'PATIENT', resourceId: req.user!.patientPublicId || req.user!.id, detail, ip: req.ip,
  });
}

portalRouter.get('/', async (req, res, next) => {
  try {
    const detail = await loadPatientDetail(req.user!.patientId!, { forPatient: true });
    if (!detail) return res.status(404).json({ error: 'Patient record not found' });
    const { rows } = await pool.query(
      `SELECT id, original_date, preferred_date, reason, status, review_note, created_at
         FROM postponement_requests WHERE patient_id = $1 ORDER BY created_at DESC`,
      [req.user!.patientId]
    );
    res.json({ ...detail, postponements: rows });
  } catch (err) {
    next(err);
  }
});

portalRouter.post('/postponements', async (req, res, next) => {
  try {
    const body = z.object({
      reason: z.string().trim().min(3).max(1000),
      preferredDate: z.string().trim().max(40).optional(),
    }).parse(req.body);
    const { rows: next_ } = await pool.query(
      `SELECT id, session_number, planned_at FROM tms_sessions
        WHERE patient_id = $1 AND status = 'SCHEDULED' ORDER BY planned_at ASC NULLS LAST LIMIT 1`,
      [req.user!.patientId]
    );
    const session = next_[0];
    if (!session) return res.status(409).json({ error: 'You have no upcoming session to postpone' });
    const { rowCount } = await pool.query(
      `SELECT 1 FROM postponement_requests WHERE tms_session_id = $1 AND status = 'PENDING'`,
      [session.id]
    );
    if (rowCount) return res.status(409).json({ error: 'A request for this session is already waiting for your doctor' });
    if (body.preferredDate && Number.isNaN(Date.parse(body.preferredDate))) {
      return res.status(400).json({ error: 'Preferred date must look like 2026-12-24 10:30' });
    }
    await pool.query(
      `INSERT INTO postponement_requests (tms_session_id, patient_id, original_date, preferred_date, reason)
       VALUES ($1,$2,$3,$4,$5)`,
      [session.id, req.user!.patientId, session.planned_at ? new Date(session.planned_at).toISOString() : 'TBD', body.preferredDate || null, body.reason]
    );
    await audit(req, 'POSTPONEMENT_REQUESTED', `Requested reschedule of session #${session.session_number}.`);
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

portalRouter.post('/check-ins', async (req, res, next) => {
  try {
    const body = z.object({
      mood: z.coerce.number().int().min(0).max(10),
      discomfort: z.coerce.number().int().min(0).max(10),
      distressFlag: z.boolean().default(false),
    }).parse(req.body);
    const { rows: sc } = await pool.query(`SELECT * FROM rating_scales WHERE code = 'SELF_CHECKIN' AND is_active = TRUE`);
    if (!sc[0]) return res.status(503).json({ error: 'Check-in questionnaire is not configured' });
    const scored = await runExecutableScoringCode(sc[0].scoring_code, body);
    const doctor = await primaryDoctorFor(req.user!.patientId!);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: sub } = await client.query(
        `INSERT INTO assessment_submissions
          (scale_id, patient_id, assessment_type, responses_json, total_score, max_score, severity_label, alert_triggered, clinical_comments, administered_by)
         VALUES ($1,$2,'Patient check-in',$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [sc[0].id, req.user!.patientId, JSON.stringify(body), scored.totalScore, scored.maxScore, scored.severityLabel, scored.alertTriggered,
         `Self-reported. Discomfort ${body.discomfort}/10.`, req.user!.id]
      );
      if (scored.alertTriggered) {
        await client.query(
          `INSERT INTO safety_alerts (patient_id, assessment_submission_id, assigned_doctor_id, severity, trigger_summary)
           VALUES ($1,$2,$3,'CRITICAL',$4)`,
          [req.user!.patientId, sub[0].id, doctor?.id || null, 'Patient check-in flagged urgent distress/self-harm indicator. Mandatory clinician review required.']
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'ASSESSMENT_SUBMITTED', `Check-in ${scored.totalScore}/${scored.maxScore}${scored.alertTriggered ? ' (safety alert raised)' : ''}.`);
    res.status(201).json({ ok: true, alertTriggered: scored.alertTriggered });
  } catch (err) {
    next(err);
  }
});

portalRouter.post('/adverse-effects', async (req, res, next) => {
  try {
    const body = z.object({
      category: z.string().trim().min(2).max(100),
      severity: z.string().trim().min(2).max(100),
      description: z.string().trim().min(3).max(5000),
    }).parse(req.body);
    const urgent = /^severe/i.test(body.severity);
    const doctor = urgent ? await primaryDoctorFor(req.user!.patientId!) : undefined;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO adverse_effect_reports (patient_id, category, severity, description) VALUES ($1,$2,$3,$4)`,
        [req.user!.patientId, body.category, body.severity, body.description]
      );
      if (urgent) {
        await client.query(
          `INSERT INTO safety_alerts (patient_id, assigned_doctor_id, severity, trigger_summary) VALUES ($1,$2,'HIGH',$3)`,
          [req.user!.patientId, doctor?.id || null, `Patient reported a severe adverse effect: ${body.category}.`]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'ADVERSE_EFFECT_REPORTED', `${body.category} (${body.severity}).`);
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

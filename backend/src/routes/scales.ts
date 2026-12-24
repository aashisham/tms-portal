import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { assertDoctorAssigned, requireAuth, requireRoles, uuidParam } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { runExecutableScoringCode } from '../services/scoring';

export const scalesRouter = Router();
scalesRouter.use(requireAuth);

scalesRouter.get('/', requireRoles('DOCTOR', 'SUPER_ADMIN'), async (_req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM rating_scales WHERE is_active = TRUE AND code <> 'SELF_CHECKIN' ORDER BY created_at ASC, code ASC");
    res.json({ scales: rows });
  } catch (err) {
    next(err);
  }
});

scalesRouter.post('/', requireRoles('DOCTOR', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const body = z.object({
      code: z.string().trim().regex(/^[A-Za-z0-9_\-]{2,40}$/, 'Code may only contain letters, digits, _ and -'),
      name: z.string().trim().min(3).max(200),
      version: z.string().trim().max(20).default('1.0'),
      licenseStatus: z.string().trim().min(3).max(200),
      maxScore: z.coerce.number().int().positive(),
      description: z.string().max(2000).default(''),
      scoringCode: z.string().min(10).max(20_000),
    }).parse(req.body);

    // Reject code that does not run or does not return the expected shape before it is saved.
    await runExecutableScoringCode(body.scoringCode, { items: [] });

    const { rows } = await pool.query(
      `INSERT INTO rating_scales (code, name, version, license_status, max_score, description, scoring_code, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [body.code.toUpperCase(), body.name, body.version, body.licenseStatus, body.maxScore, body.description, body.scoringCode, req.user!.id]
    );
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'RATING_SCALE_CREATED', resourceType: 'RATING_SCALE', resourceId: body.code.toUpperCase(),
      detail: `Created executable scale: ${body.name}`, ip: req.ip,
    });
    res.status(201).json({ scale: rows[0] });
  } catch (err) {
    next(err);
  }
});

scalesRouter.put('/:id', requireRoles('DOCTOR', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const { scoringCode } = z.object({ scoringCode: z.string().min(10).max(20_000) }).parse(req.body);
    await runExecutableScoringCode(scoringCode, { items: [] });
    const { rows } = await pool.query(
      `UPDATE rating_scales SET scoring_code = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, scoringCode]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Scale not found' });
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'RATING_SCALE_CODE_UPDATED', resourceType: 'RATING_SCALE', resourceId: rows[0].code,
      detail: `Updated executable scoring code for ${rows[0].name}.`, ip: req.ip,
    });
    res.json({ scale: rows[0] });
  } catch (err) {
    next(err);
  }
});

scalesRouter.post('/test-execute', requireRoles('DOCTOR', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const { scoringCode, responses } = z.object({
      scoringCode: z.string().min(5).max(20_000),
      responses: z.record(z.string(), z.unknown()),
    }).parse(req.body);
    const result = await runExecutableScoringCode(scoringCode, responses);
    res.json({ ok: true, result });
  } catch (err) {
    next(err);
  }
});

scalesRouter.post('/:scaleId/administer/:patientId', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const scaleId = uuidParam(req.params.scaleId);
    const patientId = uuidParam(req.params.patientId);
    const assigned = await assertDoctorAssigned(req.user!.doctorId!, patientId);
    if (!assigned) return res.status(403).json({ error: 'Not assigned to this patient' });

    const { responses, clinicalComments, assessmentType } = z.object({
      responses: z.record(z.string(), z.unknown()),
      clinicalComments: z.string().max(5000).optional(),
      assessmentType: z.string().trim().min(1).max(80).default('Interim'),
    }).parse(req.body);

    const { rows: sRows } = await pool.query('SELECT * FROM rating_scales WHERE id = $1 AND is_active = TRUE', [scaleId]);
    const scale = sRows[0];
    if (!scale) return res.status(404).json({ error: 'Scale not found' });

    const scored = await runExecutableScoringCode(scale.scoring_code, responses);

    // Submission and its safety alert are written atomically: an alert must never be lost.
    const client = await pool.connect();
    let submission: any;
    try {
      await client.query('BEGIN');
      const { rows: subRows } = await client.query(
        `INSERT INTO assessment_submissions
          (scale_id, patient_id, assessment_type, responses_json, total_score, max_score, severity_label, alert_triggered, clinical_comments, administered_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [scale.id, patientId, assessmentType, JSON.stringify(responses), scored.totalScore, scored.maxScore, scored.severityLabel, scored.alertTriggered, clinicalComments || null, req.user!.id]
      );
      submission = subRows[0];

      if (scored.alertTriggered) {
        await client.query(
          `INSERT INTO safety_alerts (patient_id, assessment_submission_id, assigned_doctor_id, severity, trigger_summary)
           VALUES ($1, $2, $3, 'CRITICAL', $4)`,
          [patientId, submission.id, req.user!.doctorId, `${scale.code} executable scoring flagged urgent clinician review (${scored.totalScore}/${scored.maxScore}).`]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'ASSESSMENT_EXECUTED', resourceType: 'ASSESSMENT', resourceId: submission.id,
      detail: `${scale.code}: ${scored.totalScore}/${scored.maxScore} (${scored.severityLabel})`, ip: req.ip,
    });
    res.status(201).json({ submission, scored });
  } catch (err) {
    next(err);
  }
});

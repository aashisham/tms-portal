import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { requireAuth, requireRoles, uuidParam } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { AUTHOR_NAME_SQL } from '../services/patientData';

/** Doctor review queue for patient-reported side effects (assigned patients only). */
export const adverseEffectsRouter = Router();
adverseEffectsRouter.use(requireAuth, requireRoles('DOCTOR'));

export const REVIEW_OUTCOMES = {
  REVIEWED: 'Reviewed — no action needed',
  FOLLOW_UP: 'Reviewed — follow-up arranged',
  PROTOCOL_ADJUSTED: 'Reviewed — protocol adjusted',
  ESCALATED: 'Escalated for urgent review',
} as const;

adverseEffectsRouter.get('/', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT ae.id, ae.patient_id, p.full_name AS patient_name, p.patient_public_id, ae.category, ae.severity,
              ae.description, ae.doctor_review_status, ae.doctor_note, ae.created_at, ae.reviewed_at,
              ${AUTHOR_NAME_SQL('ae.reviewed_by')} AS reviewed_by_name
         FROM adverse_effect_reports ae
         JOIN patient_accounts p ON p.id = ae.patient_id
        WHERE EXISTS (SELECT 1 FROM patient_doctor_assignments a
                       WHERE a.patient_id = ae.patient_id AND a.doctor_id = $1 AND a.unassigned_at IS NULL)
        ORDER BY (ae.reviewed_at IS NULL) DESC, ae.created_at DESC
        LIMIT 300`,
      [req.user!.doctorId]
    );
    res.json({ reports: rows });
  } catch (err) {
    next(err);
  }
});

adverseEffectsRouter.post('/:id/review', async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const body = z.object({
      outcome: z.enum(['REVIEWED', 'FOLLOW_UP', 'PROTOCOL_ADJUSTED', 'ESCALATED']),
      // Shown to the patient in their portal, so keep it plain-language.
      note: z.string().trim().min(3).max(2000),
    }).parse(req.body);
    const { rows } = await pool.query(
      `UPDATE adverse_effect_reports ae
          SET doctor_review_status = $3, doctor_note = $4, reviewed_by = $5, reviewed_at = NOW()
        WHERE ae.id = $1
          AND EXISTS (SELECT 1 FROM patient_doctor_assignments a
                       WHERE a.patient_id = ae.patient_id AND a.doctor_id = $2 AND a.unassigned_at IS NULL)
        RETURNING ae.patient_id, ae.category,
                  (SELECT patient_public_id FROM patient_accounts WHERE id = ae.patient_id) AS public_id`,
      [id, req.user!.doctorId, REVIEW_OUTCOMES[body.outcome], body.note, req.user!.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Report not found or not your patient' });
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'ADVERSE_EFFECT_REVIEWED', resourceType: 'PATIENT', resourceId: rows[0].public_id,
      detail: `${rows[0].category}: ${REVIEW_OUTCOMES[body.outcome]}.`, ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

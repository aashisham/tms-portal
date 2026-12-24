import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { requireAuth, requireRoles, uuidParam } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { AUTHOR_NAME_SQL } from '../services/patientData';
import { sendApprovedWhatsAppTemplate } from '../services/whatsapp';

export const postponementsRouter = Router();
postponementsRouter.use(requireAuth, requireRoles('DOCTOR'));

postponementsRouter.get('/', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT pr.id, pr.patient_id, pr.tms_session_id, s.session_number, pr.original_date, pr.preferred_date,
              pr.reason, pr.status, pr.review_note, pr.created_at, pr.reviewed_at,
              ${AUTHOR_NAME_SQL('pr.reviewed_by')} AS reviewed_by_name
         FROM postponement_requests pr
         LEFT JOIN tms_sessions s ON s.id = pr.tms_session_id
        WHERE EXISTS (SELECT 1 FROM patient_doctor_assignments a
                       WHERE a.patient_id = pr.patient_id AND a.doctor_id = $1 AND a.unassigned_at IS NULL)
        ORDER BY pr.created_at DESC`,
      [req.user!.doctorId]
    );
    res.json({ postponements: rows });
  } catch (err) {
    next(err);
  }
});

postponementsRouter.post('/:id/decision', async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const { decision, note } = z.object({
      decision: z.enum(['APPROVED', 'REJECTED']),
      note: z.string().trim().max(1000).optional(),
    }).parse(req.body);

    const client = await pool.connect();
    let pr: any;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT pr.*, p.patient_public_id, p.whatsapp, p.whatsapp_consent
           FROM postponement_requests pr JOIN patient_accounts p ON p.id = pr.patient_id
          WHERE pr.id = $1 AND pr.status = 'PENDING'
            AND EXISTS (SELECT 1 FROM patient_doctor_assignments a
                         WHERE a.patient_id = pr.patient_id AND a.doctor_id = $2 AND a.unassigned_at IS NULL)
          FOR UPDATE OF pr`,
        [id, req.user!.doctorId]
      );
      pr = rows[0];
      if (!pr) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Request not found, already decided, or not your patient' });
      }
      let reviewNote = note || '';
      if (decision === 'APPROVED') {
        const preferred = pr.preferred_date ? new Date(pr.preferred_date) : null;
        if (preferred && !Number.isNaN(preferred.getTime()) && pr.tms_session_id) {
          // Original date stays preserved on the request row; only the session moves.
          await client.query(
            // Moving the session re-arms its reminder for the new time.
            `UPDATE tms_sessions SET planned_at = $2, reminder_sent_at = NULL, updated_by = $3 WHERE id = $1 AND status = 'SCHEDULED'`,
            [pr.tms_session_id, preferred.toISOString(), req.user!.id]
          );
          reviewNote ||= `Rescheduled to ${pr.preferred_date}. Original preserved.`;
        } else {
          reviewNote ||= 'Approved; clinic will contact you with the next available slot.';
        }
      } else {
        reviewNote ||= 'Retained original schedule.';
      }
      await client.query(
        `UPDATE postponement_requests SET status = $2, reviewed_by = $3, review_note = $4, reviewed_at = NOW() WHERE id = $1`,
        [id, decision, req.user!.id, reviewNote]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    if (pr.whatsapp_consent) {
      await sendApprovedWhatsAppTemplate({
        to: pr.whatsapp,
        patientPublicId: pr.patient_public_id,
        templateName: 'postponement_update',
        parameters: [],
        bodyPreview: 'Your reschedule request has been updated. Please sign in to your portal to view your schedule.',
      });
    }
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: `POSTPONEMENT_${decision}`, resourceType: 'PATIENT', resourceId: pr.patient_public_id,
      detail: `Postponement request ${decision.toLowerCase()}.`, ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

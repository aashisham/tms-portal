import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { requireAuth, requireRoles, uuidParam } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { AUTHOR_NAME_SQL } from '../services/patientData';

export const safetyRouter = Router();
safetyRouter.use(requireAuth, requireRoles('DOCTOR'));

safetyRouter.get('/', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT sa.*, p.full_name AS patient_name, p.patient_public_id,
              COALESCE((SELECT json_agg(json_build_object(
                         'by', ${AUTHOR_NAME_SQL('x.acted_by')}, 'at', x.created_at, 'note', x.clinical_notes) ORDER BY x.created_at)
                          FROM safety_alert_actions x WHERE x.alert_id = sa.id), '[]'::json) AS actions
         FROM safety_alerts sa
         JOIN patient_accounts p ON p.id = sa.patient_id
        WHERE sa.assigned_doctor_id = $1
        ORDER BY sa.created_at DESC`,
      [req.user!.doctorId]
    );
    res.json({ alerts: rows });
  } catch (err) {
    next(err);
  }
});

safetyRouter.post('/:id/acknowledge', async (req, res, next) => {
  try {
    const alertId = uuidParam(req.params.id);
    const { clinicalNotes } = z.object({ clinicalNotes: z.string().trim().min(5).max(5000) }).parse(req.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE safety_alerts SET status = 'ACTION_RECORDED'
          WHERE id = $1 AND assigned_doctor_id = $2 AND status <> 'ACTION_RECORDED' AND status <> 'CLOSED'
          RETURNING patient_id`,
        [alertId, req.user!.doctorId]
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Alert not found, already actioned, or not assigned to you' });
      }
      await client.query(
        `INSERT INTO safety_alert_actions (alert_id, acted_by, clinical_notes) VALUES ($1,$2,$3)`,
        [alertId, req.user!.id, clinicalNotes]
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
      action: 'SAFETY_ALERT_ACTION_RECORDED', resourceType: 'SAFETY_ALERT', resourceId: alertId,
      detail: 'Clinician documented escalation follow-up action.', ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

import { Router } from 'express';
import { pool } from '../db/pool';
import { requireAuth, requireRoles } from '../middleware/auth';

/** WhatsApp template log, limited to the requesting doctor's own patients. */
export const messagesRouter = Router();
messagesRouter.use(requireAuth, requireRoles('DOCTOR'));

messagesRouter.get('/', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT m.id, m.patient_public_id, m.template_name, m.status, m.body_preview, m.created_at
         FROM message_logs m
         JOIN patient_accounts p ON p.patient_public_id = m.patient_public_id
         JOIN patient_doctor_assignments a ON a.patient_id = p.id AND a.doctor_id = $1 AND a.unassigned_at IS NULL
        ORDER BY m.created_at DESC LIMIT 200`,
      [req.user!.doctorId]
    );
    res.json({ logs: rows });
  } catch (err) {
    next(err);
  }
});

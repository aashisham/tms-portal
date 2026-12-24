import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { requireAuth, requireRoles, uuidParam } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { BOOKING_SERVICES } from '../services/booking';
import { AUTHOR_NAME_SQL, registerPatient } from '../services/patientData';
import { formatAppointment, sendAppointmentConfirmation } from '../services/reminders';
import { sendApprovedWhatsAppTemplate } from '../services/whatsapp';

/** Staff queue for website booking requests. */
export const bookingsRouter = Router();
bookingsRouter.use(requireAuth, requireRoles('DOCTOR', 'SUPER_ADMIN'));

bookingsRouter.get('/', async (req, res, next) => {
  try {
    const { status } = z.object({ status: z.enum(['PENDING', 'CONFIRMED', 'DECLINED', 'ALL']).default('ALL') }).parse(req.query);
    const { rows } = await pool.query(
      `SELECT b.id, b.reference, b.service, b.preferred_start, b.full_name, b.dob, b.phone, b.whatsapp, b.email, b.notes,
              b.whatsapp_consent, b.status, b.created_at, b.handled_at, b.handled_note,
              ${AUTHOR_NAME_SQL('b.handled_by')} AS handled_by_name,
              pa.patient_public_id AS linked_patient_public_id,
              -- Possible existing patient: same date of birth and same phone/WhatsApp number
              (SELECT json_agg(p.patient_public_id) FROM patient_accounts p
                WHERE p.dob = b.dob
                  AND regexp_replace(p.whatsapp, '[^0-9]', '', 'g') IN (regexp_replace(b.whatsapp, '[^0-9]', '', 'g'), regexp_replace(b.phone, '[^0-9]', '', 'g'))
              ) AS possible_existing
         FROM booking_requests b
         LEFT JOIN patient_accounts pa ON pa.id = b.patient_id
        WHERE ($1 = 'ALL' OR b.status = $1)
        ORDER BY (b.status = 'PENDING') DESC, b.preferred_start ASC
        LIMIT 300`,
      [status]
    );
    res.json({ requests: rows, services: BOOKING_SERVICES });
  } catch (err) {
    next(err);
  }
});

// Confirm: registers the person as a patient of the confirming doctor and books session #1.
bookingsRouter.post('/:id/confirm', requireRoles('DOCTOR'), async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const body = z.object({
      diagnosisLabel: z.string().trim().min(2).max(200),
      diagnosisCode: z.string().trim().min(1).max(20),
      protocolPace: z.enum(['normal', 'rapid']).default('normal'),
      appointmentAt: z.string().datetime({ offset: true }).optional(),
    }).parse(req.body);

    const client = await pool.connect();
    let result: { reference: string; publicId: string; patientId: string; at: string };
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`SELECT * FROM booking_requests WHERE id = $1 FOR UPDATE`, [id]);
      const b = rows[0];
      if (!b || b.status !== 'PENDING') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This request was already handled' });
      }
      const at = body.appointmentAt || new Date(b.preferred_start).toISOString();
      const { patient } = await registerPatient(client, {
        fullName: b.full_name, dob: b.dob, mobile: b.phone, whatsapp: b.whatsapp, whatsappConsent: b.whatsapp_consent,
        diagnosisLabel: body.diagnosisLabel, diagnosisCode: body.diagnosisCode, protocolPace: body.protocolPace,
        firstAppointmentAt: at, doctorId: req.user!.doctorId!, authorUserId: req.user!.id,
      });
      await client.query(
        `UPDATE booking_requests SET status = 'CONFIRMED', patient_id = $2, handled_by = $3, handled_at = NOW() WHERE id = $1`,
        [id, patient.id, req.user!.id]
      );
      await client.query('COMMIT');
      result = { reference: b.reference, publicId: patient.patient_public_id, patientId: patient.id, at };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    await sendAppointmentConfirmation(result.patientId, result.at);
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'BOOKING_CONFIRMED', resourceType: 'PATIENT', resourceId: result.publicId,
      detail: `Website request ${result.reference} confirmed for ${formatAppointment(result.at)}; patient registered.`, ip: req.ip,
    });
    res.json({ ok: true, patientPublicId: result.publicId, patientId: result.patientId });
  } catch (err) {
    next(err);
  }
});

bookingsRouter.post('/:id/decline', async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const { note } = z.object({ note: z.string().trim().min(3).max(1000) }).parse(req.body);
    const { rows } = await pool.query(
      `UPDATE booking_requests SET status = 'DECLINED', handled_by = $2, handled_at = NOW(), handled_note = $3
        WHERE id = $1 AND status = 'PENDING'
        RETURNING reference, whatsapp, whatsapp_consent`,
      [id, req.user!.id, note]
    );
    const b = rows[0];
    if (!b) return res.status(409).json({ error: 'This request was already handled' });
    if (b.whatsapp_consent) {
      // The internal note is never sent; the message only says the clinic will be in touch.
      await sendApprovedWhatsAppTemplate({
        to: b.whatsapp, patientPublicId: b.reference, templateName: 'booking_update', parameters: [b.reference],
        bodyPreview: `Your appointment request ${b.reference} could not be confirmed for the requested time. The clinic will contact you to arrange another time.`,
      }).catch((err) => console.error('booking_update send failed:', err.message));
    }
    await writeAuditLog({
      actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
      action: 'BOOKING_DECLINED', resourceType: 'BOOKING', resourceId: b.reference, detail: `Declined: ${note}`, ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

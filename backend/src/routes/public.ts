import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { pool } from '../db/pool';
import { hashIp, writeAuditLog } from '../services/audit';
import {
  BOOKING_SERVICES, BOOKING_SERVICE_IDS, getAvailability, getBookingSettings, isValidSlot, newBookingReference, slotHasRoom,
} from '../services/booking';
import { rateLimiter } from '../services/rateLimiter';
import { formatAppointment } from '../services/reminders';
import { sendApprovedWhatsAppTemplate } from '../services/whatsapp';

/**
 * Unauthenticated endpoints used by the embeddable "Book now" widget on the clinic website.
 * They expose only clinic hours and free/busy slots — never patient data.
 */
export const publicRouter = Router();

const availabilityLimiter = rateLimiter('availability', { windowMs: 60_000, limit: 60 });
const submitLimiter = rateLimiter('booking', {
  windowMs: 60 * 60_000, limit: 5,
  message: { error: 'Too many booking requests from this connection. Please call the clinic instead.' },
});

publicRouter.get('/booking/config', async (_req, res, next) => {
  try {
    const cfg = await getBookingSettings();
    res.json({
      timezone: env.CLINIC_TIMEZONE,
      onlineBookingEnabled: cfg.onlineBookingEnabled,
      slotMinutes: cfg.slotMinutes,
      horizonDays: cfg.horizonDays,
      services: BOOKING_SERVICES.filter((s) => cfg.enabledServices.includes(s.id))
        .map(({ id, label, description }) => ({ id, label, description })),
    });
  } catch (err) {
    next(err);
  }
});

publicRouter.get('/booking/availability', availabilityLimiter, async (req, res, next) => {
  try {
    const q = z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      days: z.coerce.number().int().min(1).max(31).default(14),
    }).parse(req.query);
    res.json({ timezone: env.CLINIC_TIMEZONE, days: await getAvailability(q.from, q.days) });
  } catch (err) {
    next(err);
  }
});

const phone = z.string().trim().regex(/^\+?[0-9\- ]{6,20}$/, 'Please enter a valid phone number');

publicRouter.post('/booking/requests', submitLimiter, async (req, res, next) => {
  try {
    const body = z.object({
      service: z.enum(BOOKING_SERVICE_IDS),
      slotStart: z.string().datetime({ offset: true }),
      fullName: z.string().trim().min(2, 'Please enter your full name').max(200),
      dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date of birth must be YYYY-MM-DD')
        .refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v) < new Date(), 'Please enter a valid date of birth'),
      phone,
      whatsapp: phone.optional(),
      email: z.string().trim().email('Please enter a valid email').max(254).optional().or(z.literal('')),
      notes: z.string().trim().max(1000).optional(),
      contactConsent: z.literal(true, { error: 'Please agree to be contacted about your request' }),
      whatsappConsent: z.boolean().default(false),
      website: z.string().optional(), // honeypot: real users never see or fill this
    }).parse(req.body);

    // Bots fill every field. Pretend success so they learn nothing.
    if (body.website) return res.status(201).json({ ok: true, reference: newBookingReference() });

    const cfg = await getBookingSettings();
    if (!cfg.onlineBookingEnabled) {
      return res.status(503).json({ error: 'Online booking is paused at the moment. Please call the clinic to book.' });
    }
    if (!cfg.enabledServices.includes(body.service)) {
      return res.status(400).json({ error: 'That service is not available for online booking. Please choose another.' });
    }
    const start = new Date(body.slotStart);
    if (!isValidSlot(start, cfg)) {
      return res.status(400).json({ error: 'That time is not available for booking. Please choose another slot.' });
    }

    const reference = newBookingReference();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialise bookings for the same slot so two people can't both take the last place.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`booking-slot:${start.toISOString()}`]);
      if (!(await slotHasRoom(client, start, cfg))) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Sorry, that time was just taken. Please choose another slot.' });
      }
      await client.query(
        `INSERT INTO booking_requests
          (reference, service, preferred_start, full_name, dob, phone, whatsapp, email, notes,
           contact_consent, whatsapp_consent, source_origin, ip_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [reference, body.service, start.toISOString(), body.fullName, body.dob, body.phone, body.whatsapp || body.phone,
         body.email || null, body.notes || null, true, body.whatsappConsent,
         String(req.headers.origin || '').slice(0, 200) || null, hashIp(req.ip)]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const when = formatAppointment(start);
    if (body.whatsappConsent) {
      await sendApprovedWhatsAppTemplate({
        to: body.whatsapp || body.phone,
        patientPublicId: reference,
        templateName: 'booking_received',
        parameters: [reference, when],
        bodyPreview: `We received your appointment request ${reference} for ${when}. The clinic will confirm with you shortly.`,
      }).catch((err) => console.error('booking_received send failed:', err.message));
    }
    await writeAuditLog({
      actorName: 'PUBLIC_WEBSITE', actorRole: 'PUBLIC', action: 'BOOKING_REQUESTED',
      resourceType: 'BOOKING', resourceId: reference, detail: `Requested ${body.service} for ${when}.`, ip: req.ip,
    });
    res.status(201).json({ ok: true, reference, when });
  } catch (err) {
    next(err);
  }
});

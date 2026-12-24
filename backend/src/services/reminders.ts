import { env } from '../config/env';
import { pool } from '../db/pool';
import { purgeExpired } from './otpStore';
import { sendApprovedWhatsAppTemplate } from './whatsapp';

/** Formats an appointment time in the clinic's own time zone, e.g. "Tue 22 Dec, 10:00". */
export function formatAppointment(at: Date | string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: env.CLINIC_TIMEZONE,
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(at));
}

/** PHI-free confirmation when a session is booked or moved. Never throws. */
export async function sendAppointmentConfirmation(patientId: string, plannedAt: Date | string): Promise<void> {
  try {
    const { rows } = await pool.query(
      'SELECT patient_public_id, whatsapp, whatsapp_consent FROM patient_accounts WHERE id = $1',
      [patientId]
    );
    const p = rows[0];
    if (!p || !p.whatsapp_consent) return;
    const when = formatAppointment(plannedAt);
    await sendApprovedWhatsAppTemplate({
      to: p.whatsapp,
      patientPublicId: p.patient_public_id,
      templateName: 'appointment_confirmed',
      parameters: [when],
      bodyPreview: `Your appointment is confirmed for ${when}. Please contact the clinic if you need to reschedule.`,
    });
  } catch (err) {
    console.error('Appointment confirmation failed:', (err as Error).message);
  }
}

/**
 * Sends one WhatsApp reminder per booked session, REMINDER_LEAD_HOURS before it.
 * Rows are claimed with FOR UPDATE SKIP LOCKED, so several API instances never double-send.
 * Messages carry only the date/time — no diagnosis, protocol or clinical detail.
 */
export async function runAppointmentReminders(): Promise<{ sent: number; skipped: number; failed: number }> {
  const { rows } = await pool.query(
    `UPDATE tms_sessions s SET reminder_sent_at = NOW()
       FROM patient_accounts p
      WHERE s.id IN (
              SELECT id FROM tms_sessions
               WHERE status = 'SCHEDULED' AND reminder_sent_at IS NULL
                 AND planned_at > NOW() AND planned_at <= NOW() + make_interval(hours => $1)
               ORDER BY planned_at
               LIMIT 200
               FOR UPDATE SKIP LOCKED)
        AND p.id = s.patient_id
    RETURNING s.id, s.planned_at, p.patient_public_id, p.whatsapp, p.whatsapp_consent`,
    [env.REMINDER_LEAD_HOURS]
  );

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const r of rows) {
    if (!r.whatsapp_consent) {
      skipped += 1; // stays marked so we don't re-check it every run
      continue;
    }
    const when = formatAppointment(r.planned_at);
    const result = await sendApprovedWhatsAppTemplate({
      to: r.whatsapp,
      patientPublicId: r.patient_public_id,
      templateName: 'appointment_reminder',
      parameters: [when],
      bodyPreview: `Reminder: you have an appointment on ${when}. Please contact the clinic if you need to reschedule.`,
    }).catch(() => ({ status: 'FAILED' }));
    if (result.status === 'FAILED') {
      failed += 1;
      // Un-claim so the next run retries (until the appointment time passes).
      await pool.query('UPDATE tms_sessions SET reminder_sent_at = NULL WHERE id = $1', [r.id]);
    } else {
      sent += 1;
    }
  }
  if (rows.length) console.info(`[reminders] sent=${sent} skipped=${skipped} failed=${failed}`);
  return { sent, skipped, failed };
}

/** One scheduled run: reminders, then housekeeping. Logs problems instead of throwing. */
export async function runScheduledJobs(): Promise<void> {
  await runAppointmentReminders().catch((err) => console.error('[reminders] run failed:', err.message));
  await purgeExpired().catch((err) => console.error('[cleanup] run failed:', err.message));
}

/** Starts the reminder timer (REMINDER_INTERVAL_MINUTES = 0 disables it). */
export function startReminderScheduler(): void {
  if (!env.REMINDER_INTERVAL_MINUTES) {
    console.info('[reminders] scheduler disabled');
    return;
  }
  runScheduledJobs();
  setInterval(runScheduledJobs, env.REMINDER_INTERVAL_MINUTES * 60_000).unref();
}

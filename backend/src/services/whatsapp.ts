import { env } from '../config/env';
import { pool } from '../db/pool';

const ALLOWED_TEMPLATES = new Set([
  'portal_verification_code',
  'appointment_confirmed',
  'appointment_reminder',
  'postponement_update',
  'booking_received',
  'booking_update',
]);

/** Test installations without WhatsApp keys show messages in the private API log. Never production. */
export function messagesGoToLog(): boolean {
  const configured = Boolean(env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_ACCESS_TOKEN);
  return !configured && (env.NODE_ENV === 'development' || env.NODE_ENV === 'staging');
}

/** Digits with country code, as Meta needs. Nepali mobiles are often typed without it (98XXXXXXXX). */
export function toWhatsAppNumber(input: string): string {
  const digits = input.replace(/\D/g, '');
  if (input.trim().startsWith('+')) return digits;
  if (digits.startsWith('00')) return digits.slice(2);
  return /^0?9[678]\d{8}$/.test(digits) ? `977${digits.replace(/^0/, '')}` : digits;
}

/** The request body for Meta's Cloud API. */
export function buildTemplateMessage(to: string, templateName: string, parameters: string[]) {
  const text = parameters.map((value) => ({ type: 'text', text: value }));
  const components: object[] = text.length ? [{ type: 'body', parameters: text }] : [];
  if (templateName === 'portal_verification_code') {
    // Authentication templates need the code a second time, for the "Copy code" button.
    components.push({ type: 'button', sub_type: 'url', index: '0', parameters: text });
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toWhatsAppNumber(to),
    type: 'template',
    template: { name: templateName, language: { code: 'en' }, ...(components.length && { components }) },
  };
}

/** Meta's reason for refusing a message, for the private log, without any phone number in it. */
async function failureReason(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as
    { error?: { code?: number; message?: string; error_data?: { details?: string } } } | null;
  const e = body?.error;
  const reason = [e?.code && `code ${e.code}`, e?.message, e?.error_data?.details].filter(Boolean).join(' - ');
  return reason.replace(/\+?\d{8,}/g, '[number]').slice(0, 300);
}

/**
 * Sends ONLY approved, PHI-free WhatsApp Business templates.
 * Zero diagnoses, questionnaire answers, or suicide-risk details are allowed.
 */
export async function sendApprovedWhatsAppTemplate(params: {
  to: string;
  patientPublicId: string;
  templateName: string;
  parameters: string[];
  bodyPreview: string;
}): Promise<{ status: string; providerMessageId: string }> {
  if (!ALLOWED_TEMPLATES.has(params.templateName)) {
    throw new Error(`Disallowed WhatsApp template: ${params.templateName}`);
  }

  let status = 'MOCK_DELIVERED';
  let providerMessageId = `mock_${Date.now()}`;

  if (env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_ACCESS_TOKEN) {
    try {
      const res = await fetch(`${env.WHATSAPP_API_URL}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(buildTemplateMessage(params.to, params.templateName, params.parameters)),
      });
      if (!res.ok) {
        status = 'FAILED';
        console.error(`WhatsApp send failed (${params.templateName}): HTTP ${res.status} ${await failureReason(res)}`);
      } else {
        const json = (await res.json()) as { messages?: Array<{ id: string }> };
        status = 'SENT';
        providerMessageId = json.messages?.[0]?.id || providerMessageId;
      }
    } catch (err) {
      // Network error / timeout: record the failure instead of crashing the request.
      status = 'FAILED';
      console.error('WhatsApp send error:', (err as Error).message);
    }
  }

  if (messagesGoToLog()) {
    // Test installations only, never production: WhatsApp is not configured, so show the message in the API log
    // (this is how you read the OTP code when testing portal activation).
    console.info(`[whatsapp:mock] to=${params.patientPublicId} template=${params.templateName} params=${JSON.stringify(params.parameters)}`);
  }

  await pool.query(
    `INSERT INTO message_logs (patient_public_id, template_name, status, provider_message_id, body_preview)
     VALUES ($1, $2, $3, $4, $5)`,
    [params.patientPublicId, params.templateName, status, providerMessageId, params.bodyPreview]
  );

  return { status, providerMessageId };
}

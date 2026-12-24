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
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: params.to.replace(/[^\d]/g, ''),
          type: 'template',
          template: {
            name: params.templateName,
            language: { code: 'en' },
            components: [
              {
                type: 'body',
                parameters: params.parameters.map((text) => ({ type: 'text', text })),
              },
            ],
          },
        }),
      });
      if (!res.ok) {
        status = 'FAILED';
        console.error(`WhatsApp send failed: HTTP ${res.status}`);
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

  if (status === 'MOCK_DELIVERED' && (env.NODE_ENV === 'development' || env.NODE_ENV === 'staging')) {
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

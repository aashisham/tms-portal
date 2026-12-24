import dotenv from 'dotenv';
import { z } from 'zod';
import { isSupabaseHost } from '../db/connection';

dotenv.config();

const DEV_PEPPER = 'dev-only-change-in-production';

const EnvSchema = z
  .object({
    PORT: z.coerce.number().default(4000),
    NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    DATABASE_URL: z.string().min(1),
    // The database server's CA certificate (PEM). Turns on an encrypted, verified connection.
    DATABASE_CA_CERT: z.string().optional().transform((v) => v || undefined),
    // Connections per API instance. Edge Functions run many small instances, so they use fewer.
    DATABASE_POOL_SIZE: z.coerce.number().int().min(1).max(50).default(15),
    CORS_ORIGIN: z.string().default('http://localhost:8080'),
    // Number of reverse proxies in front of the API (nginx in docker-compose = 1).
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
    // WhatsApp appointment reminders
    CLINIC_TIMEZONE: z.string().default('Asia/Kathmandu'),
    REMINDER_LEAD_HOURS: z.coerce.number().min(1).max(168).default(24),
    REMINDER_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(15),
    // Public booking widget
    BOOKING_ALLOWED_ORIGINS: z
      .string()
      .default('http://localhost:8080')
      .transform((v) => v.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean)),
    BOOKING_DAYS: z
      .string()
      .default('0,1,2,3,4,5')
      .transform((v) => v.split(',').map((d) => Number(d.trim())).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)),
    BOOKING_OPEN: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM').default('09:00'),
    BOOKING_CLOSE: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM').default('18:00'),
    BOOKING_SLOT_MINUTES: z.coerce.number().int().min(10).max(240).default(30),
    BOOKING_SLOT_CAPACITY: z.coerce.number().int().min(1).max(20).default(1),
    BOOKING_MIN_NOTICE_HOURS: z.coerce.number().min(0).max(240).default(12),
    BOOKING_HORIZON_DAYS: z.coerce.number().int().min(1).max(180).default(30),
    SESSION_TTL_SECONDS: z.coerce.number().default(43200),
    OTP_TTL_SECONDS: z.coerce.number().default(300),
    OTP_PEPPER: z.string().default(DEV_PEPPER),
    WHATSAPP_API_URL: z.string().default('https://graph.facebook.com/v20.0'),
    WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
    WHATSAPP_ACCESS_TOKEN: z.string().optional(),
    WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  })
  .superRefine((cfg, ctx) => {
    const isProdLike = cfg.NODE_ENV === 'production' || cfg.NODE_ENV === 'staging';
    const weakPepper =
      cfg.OTP_PEPPER === DEV_PEPPER || cfg.OTP_PEPPER.startsWith('replace_with') || cfg.OTP_PEPPER.length < 32;
    if (isProdLike) {
      const bad = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
      if (/change_me/i.test(cfg.DATABASE_URL)) bad('DATABASE_URL', 'Set a real database password (POSTGRES_PASSWORD) before going live');
      if (!/^https:\/\//.test(cfg.CORS_ORIGIN)) bad('CORS_ORIGIN', 'CORS_ORIGIN must be the portal\'s https:// address in staging/production');
      const insecure = cfg.BOOKING_ALLOWED_ORIGINS.filter((o) => !o.startsWith('https://'));
      if (insecure.length) bad('BOOKING_ALLOWED_ORIGINS', `Only https:// website origins are allowed in staging/production (remove ${insecure.join(', ')})`);
    }
    if (isSupabaseHost(cfg.DATABASE_URL) && !cfg.DATABASE_CA_CERT) {
      ctx.addIssue({ code: 'custom', path: ['DATABASE_CA_CERT'], message: 'Required for Supabase, so patient data is never sent unencrypted' });
    }
    if (isProdLike && weakPepper) {
      ctx.addIssue({
        code: 'custom',
        path: ['OTP_PEPPER'],
        message: 'OTP_PEPPER must be a random secret of at least 32 characters in staging/production',
      });
    }
  });

export const env = EnvSchema.parse(process.env);

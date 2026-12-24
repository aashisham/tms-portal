/**
 * Supabase Edge Function entry point: the same API as index.ts.
 * The function is named "api", so its public paths (/api/v1/...) match the API's own routes.
 *
 * Two kinds of caller are accepted, each with its own secret:
 *  - the portal's Cloudflare Pages site, which forwards visitors' requests (PROXY_SECRET)
 *  - Supabase's scheduler, which may only start the reminder job (CRON_SECRET)
 * Everything else is refused, so nobody can skip the site and pretend to have another IP address.
 */
import crypto from 'crypto';
import express, { Request } from 'express';
import { z } from 'zod';
import { app } from '../app';
import { runScheduledJobs } from '../services/reminders';

const secret = z.string().min(32, 'Must be at least 32 random characters');
const { PROXY_SECRET, CRON_SECRET } = z.object({ PROXY_SECRET: secret, CRON_SECRET: secret }).parse(process.env);

function hasSecret(req: Request, header: string, expected: string): boolean {
  const digest = (v: string) => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(digest(String(req.headers[header] || '')), digest(expected));
}

const edge = express();
edge.disable('x-powered-by');

edge.post('/api/v1/internal/run-jobs', async (req, res) => {
  if (!hasSecret(req, 'x-cron-secret', CRON_SECRET)) return res.status(403).json({ error: 'Forbidden' });
  await runScheduledJobs();
  res.json({ ok: true });
});

edge.use((req, res, next) => {
  if (!hasSecret(req, 'x-proxy-secret', PROXY_SECRET)) return res.status(403).json({ error: 'Forbidden' });
  // The site reports the visitor's address as Cloudflare saw it. Hosting gateways add their own
  // X-Forwarded-For entries, so those are ignored.
  const ip = String(req.headers['x-visitor-ip'] || '');
  delete req.headers['x-forwarded-for'];
  delete req.headers['x-proxy-secret'];
  Object.defineProperty(req, 'ip', { value: ip || undefined, configurable: true });
  next();
});
edge.use(app);
edge.listen(8000);

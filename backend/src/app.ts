import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { env } from './config/env';
import { adminRouter } from './routes/admin';
import { adverseEffectsRouter } from './routes/adverseEffects';
import { bookingsRouter } from './routes/bookings';
import { publicRouter } from './routes/public';
import { authRouter } from './routes/auth';
import { messagesRouter } from './routes/messages';
import { patientsRouter } from './routes/patients';
import { portalRouter } from './routes/portal';
import { postponementsRouter } from './routes/postponements';
import { safetyRouter } from './routes/safety';
import { scalesRouter } from './routes/scales';
import { adminScreeningRouter, portalScreeningRouter, screeningRouter } from './routes/screening';
import { TMS_COIL_PROTOCOLS } from './services/protocols';
import { rateLimiter } from './services/rateLimiter';

/** The API itself. index.ts runs it on Node, edge/index.ts on Supabase. */
export const app = express();

// Behind nginx: without this every request appears to come from the proxy's IP,
// so the rate limiter would throttle all users together and audit IPs are useless.
app.set('trust proxy', env.TRUST_PROXY_HOPS);

app.use(helmet());

// Public booking API for the website widget: its own CORS policy (listed website origins,
// no cookies) and a small body limit. Mounted before the portal's credentialed CORS.
app.use(
  '/api/v1/public',
  cors({ origin: env.BOOKING_ALLOWED_ORIGINS, credentials: false, methods: ['GET', 'POST'], maxAge: 600 }),
  express.json({ limit: '16kb' }),
  publicRouter
);

// Only the portal's own address gets a credentialed CORS grant; other origins get no CORS headers at all.
app.use(cors({ origin: (origin, cb) => cb(null, origin === env.CORS_ORIGIN), credentials: true }));

// CSRF defence in depth (the session cookie is already SameSite=Strict): refuse state-changing
// requests that a browser marks as cross-site, or whose Origin is neither this host nor CORS_ORIGIN.
app.use('/api/', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return res.status(403).json({ error: 'Cross-site request blocked' });
  }
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    let host = '';
    try { host = new URL(origin).host; } catch { /* malformed */ }
    if (host !== req.headers.host && origin !== env.CORS_ORIGIN) {
      return res.status(403).json({ error: 'Cross-site request blocked' });
    }
  } else if (origin === 'null') {
    return res.status(403).json({ error: 'Cross-site request blocked' });
  }
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use('/api/', rateLimiter('api', { windowMs: 15 * 60 * 1000, limit: 1000 }));

app.get('/api/v1/health', (_req, res) => {
  res.json({ status: 'ok', service: 'brainsway-tms-api', timestamp: new Date().toISOString() });
});

app.get('/api/v1/protocols', (_req, res) => {
  res.json({ protocols: TMS_COIL_PROTOCOLS });
});

app.use('/api/v1/auth', authRouter);
app.use('/api/v1/patients', patientsRouter);
app.use('/api/v1/scales', scalesRouter);
app.use('/api/v1/safety-alerts', safetyRouter);
app.use('/api/v1/admin/screening-tools', adminScreeningRouter);
app.use('/api/v1/admin', adminRouter);
app.use('/api/v1/screening', screeningRouter);
app.use('/api/v1/postponements', postponementsRouter);
app.use('/api/v1/messages', messagesRouter);
app.use('/api/v1/adverse-effects', adverseEffectsRouter);
app.use('/api/v1/booking-requests', bookingsRouter);
app.use('/api/v1/me/portal/screenings', portalScreeningRouter);
app.use('/api/v1/me/portal', portalRouter);

app.use('/api/', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) {
    return res.status(400).json({
      error: 'Invalid request',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  // PostgreSQL error codes
  if (err?.code === '22P02' || err?.code === '22007' || err?.code === '22008') {
    return res.status(400).json({ error: 'Invalid identifier or value format' });
  }
  if (err?.code === '23505') {
    return res.status(409).json({ error: 'A record with this value already exists' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON body' });
  }

  const status = Number(err?.status || err?.statusCode) || 500;
  if (status >= 500) {
    console.error('API Error:', err);
    // Never leak SQL / stack details to clients.
    return res.status(500).json({ error: 'Internal server error' });
  }
  res.status(status).json({ error: err?.message || 'Request failed' });
});

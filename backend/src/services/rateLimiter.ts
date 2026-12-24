import type { Request } from 'express';
import rateLimit, { Options, Store } from 'express-rate-limit';
import { hashIp } from './audit';
import { hitWindow, undoHit } from './otpStore';

const keyFor = (name: string, ip?: string) => `ip:${name}:${hashIp(ip)}`;

/** Per-IP limiter whose counts live in Postgres, so every API instance shares them. */
export function rateLimiter(name: string, options: Partial<Options> & { windowMs: number }) {
  const store: Store = {
    localKeys: false,
    prefix: `${name}:`, // tells the library that these limiters count separately
    async increment(ip) {
      const { count, expiresAt } = await hitWindow(keyFor(name, ip), options.windowMs / 1000);
      return { totalHits: count, resetTime: expiresAt };
    },
    decrement: (ip) => undoHit(keyFor(name, ip)),
    resetKey: async () => undefined,
  };
  return rateLimit({ standardHeaders: true, legacyHeaders: false, ...options, store });
}

/** Takes back the hit counted for this request. */
export const refundHit = (name: string, req: Request) => undoHit(keyFor(name, req.ip));

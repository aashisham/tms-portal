import crypto from 'crypto';
import { z } from 'zod';
import { env } from '../config/env';
import { pool } from '../db/pool';

/** Services shown in the public widget, with the provisional diagnosis a doctor starts from. */
export const BOOKING_SERVICES = [
  {
    id: 'tms_depression',
    label: 'Deep TMS for depression',
    description: 'Assessment and treatment planning for depression, including anxious depression.',
    defaultDiagnosis: { label: 'Major Depressive Disorder (MDD)', code: 'F33.1' },
  },
  {
    id: 'tms_ocd',
    label: 'Deep TMS for OCD',
    description: 'Assessment for obsessive-compulsive disorder.',
    defaultDiagnosis: { label: 'Obsessive-Compulsive Disorder (OCD)', code: 'F42.2' },
  },
  {
    id: 'tms_smoking',
    label: 'Deep TMS to stop smoking',
    description: 'Assessment for smoking cessation treatment.',
    defaultDiagnosis: { label: 'Smoking Addiction / Cessation', code: 'F17.2' },
  },
  {
    id: 'consultation',
    label: 'Not sure yet — first consultation',
    description: 'Talk to a psychiatrist about whether Deep TMS is right for you.',
    defaultDiagnosis: null,
  },
] as const;

export type BookingServiceId = (typeof BOOKING_SERVICES)[number]['id'];
export const BOOKING_SERVICE_IDS = BOOKING_SERVICES.map((s) => s.id) as [BookingServiceId, ...BookingServiceId[]];

// ---------------------------------------------------------------------------
// Clinic-time helpers (no date library: Intl handles the time zone)
// ---------------------------------------------------------------------------

function tzOffsetMs(date: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: env.CLINIC_TIMEZONE, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const m: Record<string, string> = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour, +m.minute, +m.second) - date.getTime();
}

/** 'YYYY-MM-DD' + clinic wall-clock time -> UTC instant. */
export function clinicTimeToUtc(dateStr: string, minutesFromMidnight: number): Date {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, mo - 1, d, 0, minutesFromMidnight);
  let utc = guess - tzOffsetMs(new Date(guess));
  const second = guess - tzOffsetMs(new Date(utc)); // correct across DST edges
  if (second !== utc) utc = second;
  return new Date(utc);
}

/** UTC instant -> clinic calendar date 'YYYY-MM-DD'. */
export function clinicDateOf(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: env.CLINIC_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function addDays(dateStr: string, n: number): string {
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// ---------------------------------------------------------------------------
// Booking settings: edited by the admin in the portal, stored in booking_settings.
// The BOOKING_* env values are only the starting point before an admin saves.
// ---------------------------------------------------------------------------

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
const timeRange = z.object({ open: HHMM, close: HHMM }).refine((r) => toMinutes(r.open) < toMinutes(r.close), {
  message: 'Closing time must be after opening time',
});

export const bookingSettingsSchema = z.object({
  /** Master switch for the website widget. */
  onlineBookingEnabled: z.boolean(),
  /** Index 0 = Sunday … 6 = Saturday. Each day has 0+ opening periods (e.g. morning and afternoon around a lunch break). */
  weeklyHours: z.array(z.array(timeRange).max(4)).length(7),
  slotMinutes: z.number().int().min(10).max(240),
  slotCapacity: z.number().int().min(1).max(20),
  minNoticeHours: z.number().int().min(0).max(24 * 14),
  horizonDays: z.number().int().min(1).max(180),
  /** Whole days when no online booking is offered (holidays, leave). */
  closedDates: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().trim().max(120).default(''),
  })).max(366),
  /** Services offered in the widget. */
  enabledServices: z.array(z.enum(BOOKING_SERVICE_IDS)).min(1, 'Offer at least one service'),
}).superRefine((v, ctx) => {
  v.weeklyHours.forEach((ranges, day) => {
    const sorted = [...ranges].sort((x, y) => toMinutes(x.open) - toMinutes(y.open));
    for (let i = 1; i < sorted.length; i++) {
      if (toMinutes(sorted[i].open) < toMinutes(sorted[i - 1].close)) {
        ctx.addIssue({ code: 'custom', path: ['weeklyHours', day], message: 'Opening periods on the same day overlap' });
      }
    }
  });
});

export type BookingSettings = z.infer<typeof bookingSettingsSchema>;

export function defaultBookingSettings(): BookingSettings {
  const range = { open: env.BOOKING_OPEN, close: env.BOOKING_CLOSE };
  return {
    onlineBookingEnabled: true,
    weeklyHours: [0, 1, 2, 3, 4, 5, 6].map((d) => (env.BOOKING_DAYS.includes(d) ? [{ ...range }] : [])),
    slotMinutes: env.BOOKING_SLOT_MINUTES,
    slotCapacity: env.BOOKING_SLOT_CAPACITY,
    minNoticeHours: env.BOOKING_MIN_NOTICE_HOURS,
    horizonDays: env.BOOKING_HORIZON_DAYS,
    closedDates: [],
    enabledServices: [...BOOKING_SERVICE_IDS],
  };
}

type Queryable = { query: typeof pool.query };
let cache: { at: number; value: BookingSettings } | null = null;
const CACHE_MS = 15_000; // several API instances pick up an admin change within 15 s

export async function getBookingSettings(client: Queryable = pool, fresh = false): Promise<BookingSettings> {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const { rows } = await client.query(`SELECT settings FROM booking_settings WHERE id = 1`);
  let value = defaultBookingSettings();
  if (rows[0]) {
    // Merge over defaults so settings saved by an older version still load.
    const parsed = bookingSettingsSchema.safeParse({ ...value, ...rows[0].settings });
    if (parsed.success) value = parsed.data;
    else console.error('booking_settings row is invalid; using defaults:', parsed.error.issues[0]?.message);
  }
  cache = { at: Date.now(), value };
  return value;
}

export async function saveBookingSettings(client: Queryable, value: BookingSettings, userId: string) {
  const clean: BookingSettings = {
    ...value,
    weeklyHours: value.weeklyHours.map((r) => [...r].sort((x, y) => toMinutes(x.open) - toMinutes(y.open))),
    closedDates: [...new Map(value.closedDates.map((c) => [c.date, c])).values()].sort((x, y) => x.date.localeCompare(y.date)),
  };
  await client.query(
    `INSERT INTO booking_settings (id, settings, updated_by, updated_at) VALUES (1, $1, $2, NOW())
     ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [JSON.stringify(clean), userId]
  );
  cache = { at: Date.now(), value: clean };
  return clean;
}

/** All slot start times (UTC) on one clinic day, ignoring occupancy. */
export function slotsForDay(dateStr: string, cfg: BookingSettings): Date[] {
  if (cfg.closedDates.some((c) => c.date === dateStr)) return [];
  const [y, mo, d] = dateStr.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const out: Date[] = [];
  for (const r of cfg.weeklyHours[weekday] || []) {
    for (let t = toMinutes(r.open); t + cfg.slotMinutes <= toMinutes(r.close); t += cfg.slotMinutes) {
      out.push(clinicTimeToUtc(dateStr, t));
    }
  }
  return out;
}

function bookableWindow(cfg: BookingSettings) {
  const now = Date.now();
  return {
    earliest: now + cfg.minNoticeHours * 3600_000,
    latest: now + cfg.horizonDays * 86400_000,
  };
}

/** How many sessions / pending requests already occupy each slot in [from, to). */
async function occupancy(from: Date, to: Date, slotMinutes: number, client: Queryable = pool) {
  const slotMs = slotMinutes * 60_000;
  const { rows } = await client.query(
    `SELECT planned_at AS at FROM tms_sessions
      WHERE status = 'SCHEDULED' AND planned_at >= $1 AND planned_at < $2
     UNION ALL
     SELECT preferred_start AS at FROM booking_requests
      WHERE status = 'PENDING' AND preferred_start >= $1 AND preferred_start < $2`,
    [from.toISOString(), to.toISOString()]
  );
  return (slotStart: Date) =>
    rows.filter((r: any) => {
      const t = new Date(r.at).getTime();
      return t >= slotStart.getTime() && t < slotStart.getTime() + slotMs;
    }).length;
}

export async function getAvailability(fromDate: string | undefined, days: number, cfg?: BookingSettings) {
  cfg = cfg || (await getBookingSettings());
  const { earliest, latest } = bookableWindow(cfg);
  const start = fromDate || clinicDateOf(new Date());
  const dates = Array.from({ length: days }, (_, i) => addDays(start, i));
  const perDay = dates.map((date) => slotsForDay(date, cfg!));
  const allSlots = perDay.flat();
  const used = allSlots.length && cfg.onlineBookingEnabled
    ? await occupancy(allSlots[0], new Date(allSlots[allSlots.length - 1].getTime() + cfg.slotMinutes * 60_000), cfg.slotMinutes)
    : () => 0;
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: env.CLINIC_TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: false });
  return dates.map((date, i) => ({
    date,
    closedReason: cfg!.closedDates.find((c) => c.date === date)?.reason || undefined,
    slots: perDay[i].map((s) => ({
      start: s.toISOString(),
      label: fmt.format(s),
      available: cfg!.onlineBookingEnabled && s.getTime() >= earliest && s.getTime() <= latest && used(s) < cfg!.slotCapacity,
    })),
  }));
}

/** True if `start` is exactly one of the clinic's slot times and inside the bookable window. */
export function isValidSlot(start: Date, cfg: BookingSettings): boolean {
  if (!cfg.onlineBookingEnabled) return false;
  const { earliest, latest } = bookableWindow(cfg);
  if (start.getTime() < earliest || start.getTime() > latest) return false;
  return slotsForDay(clinicDateOf(start), cfg).some((s) => s.getTime() === start.getTime());
}

/** Re-checks capacity for one slot inside a transaction (call after taking the slot lock). */
export async function slotHasRoom(client: Queryable, start: Date, cfg: BookingSettings): Promise<boolean> {
  const used = await occupancy(start, new Date(start.getTime() + cfg.slotMinutes * 60_000), cfg.slotMinutes, client);
  return used(start) < cfg.slotCapacity;
}

export function newBookingReference(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  const bytes = crypto.randomBytes(6);
  return 'BK-' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

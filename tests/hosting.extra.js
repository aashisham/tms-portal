// Checks specific to the hosted setup (Cloudflare Pages + Supabase). Run by run-hosting-tests.sh after the screening suite.
const { execFileSync } = require('child_process');
const PORTAL = process.env.PORTAL_URL;
const B = PORTAL + '/api/v1';
const sql = (q) => execFileSync('docker', ['exec', process.env.PG_CONTAINER, 'psql', '-tA', '-U', 'postgres', '-d', process.env.PG_DB, '-c', q]).toString().trim();
let failed = 0; let total = 0;
const ok = (name, pass, info = '') => { total += 1; if (!pass) failed += 1; console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${info}`); };

(async () => {
  // The API on Supabase only answers the portal's own site and the scheduler
  const direct = (path, headers = {}, method = 'GET') => fetch(process.env.EDGE_URL + '/api/v1' + path, { method, headers });
  ok('API refuses callers that skip the site', (await direct('/health')).status === 403);
  ok('API refuses a wrong site secret', (await direct('/health', { 'x-proxy-secret': 'x'.repeat(64) })).status === 403);
  ok('reminder job refuses a wrong secret', (await direct('/internal/run-jobs', { 'x-cron-secret': 'x'.repeat(64) }, 'POST')).status === 403);
  const viaSite = await fetch(B + '/internal/run-jobs', { method: 'POST' });
  ok('reminder job cannot be started through the site', viaSite.status === 403 || viaSite.status === 404, viaSite.status);

  // Reminders and clean-up from Supabase's scheduler
  sql(`UPDATE tms.tms_sessions SET planned_at = NOW() + INTERVAL '3 hours', reminder_sent_at = NULL
        WHERE id = (SELECT s.id FROM tms.tms_sessions s JOIN tms.patient_accounts p ON p.id = s.patient_id
                     WHERE s.status = 'SCHEDULED' AND p.whatsapp_consent LIMIT 1)`);
  sql(`INSERT INTO tms.request_counters VALUES ('expired-test', 1, NOW() - INTERVAL '1 hour')`);
  const reminders = () => Number(sql(`SELECT COUNT(*) FROM tms.message_logs WHERE template_name = 'appointment_reminder'`));
  const before = reminders();
  const run = () => direct('/internal/run-jobs', { 'x-cron-secret': process.env.CRON_SECRET }, 'POST').then((r) => r.text());
  const answer = await run();
  const sent = reminders() - before;
  ok('schedule sends the due reminder', sent >= 1, `${answer} sent=${sent}`);
  await run();
  ok('a reminder is sent only once', reminders() - before === sent);
  ok('schedule removes expired counters', sql(`SELECT COUNT(*) FROM tms.request_counters WHERE key = 'expired-test'`) === '0');

  // Four people request the same last place at the same moment
  const days = (await (await fetch(B + '/public/booking/availability?days=14')).json()).days;
  const slot = days.flatMap((d) => d.slots).filter((s) => s.available).pop();
  const book = (n, ip) => fetch(B + '/public/booking/requests', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, 'x-visitor-ip': ip },
    body: JSON.stringify({ service: 'consultation', slotStart: slot.start, fullName: `Test Person ${n}`, dob: '1990-01-01', phone: '9800000000', contactConsent: true }),
  }).then((r) => r.status);
  const same = await Promise.all([1, 2, 3, 4].map((n) => book(n, `10.0.0.${n}`)));
  ok('only one of four simultaneous bookings gets the slot', same.filter((s) => s === 201).length === 1 && same.filter((s) => s === 409).length === 3, same.join());
  const more = [];
  for (let n = 5; n < 8; n++) more.push(await book(n, `10.0.0.${n}`));
  ok('forged address headers do not avoid the limit', more.includes(429), more.join());

  // Static files
  const page = await fetch(PORTAL + '/');
  ok('page has the strict security policy', /script-src 'self'/.test(page.headers.get('content-security-policy') || ''));
  const widget = await fetch(PORTAL + '/booking-widget.js');
  ok('booking popup can be loaded by the clinic website', widget.status === 200 && widget.headers.get('cross-origin-resource-policy') === 'cross-origin' && widget.headers.get('cache-control') === 'public, max-age=600', widget.headers.get('cache-control'));

  console.log(`${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });

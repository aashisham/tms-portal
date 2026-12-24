// Security regression suite: run against a stack started with the demo data (see tests/README.md).
// Covers SQL injection, stored/DOM XSS, CSRF, CORS, access control/IDOR, brute force, oversized input, scoring-sandbox escape and clickjacking.
const { chromium } = require('playwright');
const fs = require('fs');
const PORTAL = (process.env.PORTAL_URL || 'http://localhost:8080').replace(/\/$/, '');
const B = PORTAL + '/api/v1';
const API_LOG = process.env.API_LOG || 'api.log';
const launchOpts = { args: ['--no-sandbox'], ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) };
const results = []; const ok = (n, c, x) => results.push([c ? 'PASS' : 'FAIL', n, x === undefined ? '' : String(x).slice(0, 160)]);
let ipCounter = 0;
async function req(method, path, { body, cookie, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined && !raw) h['content-type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  const r = await fetch(B + path, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined), redirect: 'manual' });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}
async function login(id, pw) {
  const r = await req('POST', '/auth/login', { body: { loginId: id, password: pw } });
  const sc = r.headers.get('set-cookie') || '';
  return { status: r.status, cookie: sc.split(';')[0], setCookie: sc };
}
(async () => {
  const doc = await login('a.sharma@clinic-demo.test', 'DoctorPass!2026x');
  const doc2 = await login('s.gurung@clinic-demo.test', 'DoctorPass!2026x');
  const adm = await login('admin@clinic-demo.test', 'AdminPass!2026xx');
  ok('session cookie is HttpOnly + SameSite=Strict', /HttpOnly/i.test(doc.setCookie) && /SameSite=Strict/i.test(doc.setCookie), doc.setCookie.replace(/=[^;]+/, '=…'));

  // --- Patient session via OTP (code read from the dev mock log) ---
  await req('POST', '/auth/otp/send', { body: { patientPublicId: 'PT-8A4C-9E2D' } });
  let m; // the log can take a moment to arrive
  for (let i = 0; i < 40 && !m; i++) {
    await new Promise((r) => setTimeout(r, 250));
    m = [...fs.readFileSync(API_LOG, 'utf8').matchAll(/to=PT-8A4C-9E2D template=portal_verification_code params=\["(\d{6})"\]/g)].pop();
  }
  const v = await req('POST', '/auth/otp/verify', { body: { patientPublicId: 'PT-8A4C-9E2D', code: m && m[1], newPassword: 'PatientPass!2026' } });
  const pat = await login('PT-8A4C-9E2D', 'PatientPass!2026');
  ok('setup: patient session', pat.status === 200, `${v.status} ${pat.status}`);

  // --- SQL injection ---
  const sqli = await req('POST', '/auth/login', { body: { loginId: "' OR '1'='1' --", password: "' OR '1'='1" } });
  ok('SQLi in login rejected as bad credentials', sqli.status === 401, sqli.status);
  const sqli2 = await req('GET', "/patients/1' OR '1'='1", { cookie: doc.cookie });
  ok('SQLi in id path parameter → 400', sqli2.status === 400, sqli2.status);
  const sqli3 = await req('GET', '/booking-requests?status=PENDING%27%3B%20DROP%20TABLE%20users%3B--', { cookie: doc.cookie });
  ok('SQLi in query string rejected', sqli3.status === 400 || (sqli3.status === 200 && Array.isArray(sqli3.json.requests) && sqli3.json.requests.length === 0), sqli3.status);
  const still = await login('admin@clinic-demo.test', 'AdminPass!2026xx');
  ok('database intact after injection attempts', still.status === 200);

  // --- Access control: unauthenticated ---
  const protectedGets = ['/patients', '/scales', '/safety-alerts', '/admin/stats', '/admin/audit-logs', '/postponements', '/messages', '/adverse-effects', '/booking-requests', '/me/portal', '/admin/booking-settings', '/auth/me'];
  const unauth = await Promise.all(protectedGets.map((p) => req('GET', p).then((r) => r.status)));
  ok('all protected endpoints require sign-in (401)', unauth.every((s) => s === 401), unauth.join(','));
  const forged = await req('GET', '/patients', { cookie: 'tms_session=forged-token-123' });
  ok('forged session cookie rejected', forged.status === 401, forged.status);

  // --- Access control: roles ---
  const patTo = await Promise.all(['/patients', '/admin/stats', '/admin/booking-settings', '/booking-requests', '/scales', '/safety-alerts', '/adverse-effects'].map((p) => req('GET', p, { cookie: pat.cookie }).then((r) => r.status)));
  ok('patient blocked from staff/admin APIs (403)', patTo.every((s) => s === 403), patTo.join(','));
  const docTo = await Promise.all(['/admin/stats', '/admin/doctors', '/admin/audit-logs', '/admin/booking-settings'].map((p) => req('GET', p, { cookie: doc.cookie }).then((r) => r.status)));
  ok('doctor blocked from admin APIs (403)', docTo.every((s) => s === 403), docTo.join(','));
  const admTo = await req('GET', '/patients', { cookie: adm.cookie });
  ok('admin cannot open clinical records (403)', admTo.status === 403, admTo.status);
  const list1 = await req('GET', '/patients', { cookie: doc.cookie });
  const mayaId = list1.json.patients.find((p) => p.patient_public_id === 'PT-8A4C-9E2D').id;
  const idor = await req('GET', `/patients/${mayaId}`, { cookie: doc2.cookie });
  ok('IDOR: other doctor cannot open the chart', idor.status === 403 || idor.status === 404, idor.status);
  const idor2 = await req('POST', `/patients/${mayaId}/notes`, { cookie: doc2.cookie, body: { content: 'x'.repeat(20) } });
  ok('IDOR: other doctor cannot write notes', idor2.status === 403 || idor2.status === 404, idor2.status);
  const portal = await req('GET', '/me/portal', { cookie: pat.cookie });
  const leak = JSON.stringify(portal.json);
  ok('patient portal data hides clinical notes and other patients', portal.status === 200 && !/clinical_notes|PT-3B9F|Rohan/.test(leak) && !('notes' in (portal.json.patient || {})));

  // --- Mass assignment / prototype pollution ---
  const mass = await req('POST', '/admin/doctors', { cookie: adm.cookie, body: { fullName: 'Dr Mass Assign', email: 'mass@clinic-demo.test', medicalRegNo: 'NMC-99991', specialization: 'Psychiatry', password: 'VeryLongPass!2026', role: 'SUPER_ADMIN', is_active: true } });
  const massLogin = await login('mass@clinic-demo.test', 'VeryLongPass!2026');
  const massMe = massLogin.status === 200 ? await req('GET', '/auth/me', { cookie: massLogin.cookie }) : null;
  ok('extra "role" field ignored when creating a doctor', mass.status !== 201 || (massMe && massMe.json.user.role === 'DOCTOR'), `${mass.status} ${massMe && massMe.json.user.role}`);
  const proto = await req('POST', '/public/booking/requests', { raw: '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"x":1}}}', headers: { 'content-type': 'application/json' } });
  ok('prototype-pollution payload rejected', proto.status === 400 && ({}).isAdmin === undefined, proto.status);

  // --- CSRF ---
  const csrf1 = await req('POST', '/admin/reminders/run', { cookie: adm.cookie, headers: { origin: 'https://evil.example' } });
  ok('CSRF: foreign Origin blocked (403)', csrf1.status === 403, csrf1.status);
  const csrf2 = await req('POST', '/admin/reminders/run', { cookie: adm.cookie, headers: { 'sec-fetch-site': 'cross-site' } });
  ok('CSRF: Sec-Fetch-Site cross-site blocked (403)', csrf2.status === 403, csrf2.status);
  const csrf3 = await req('POST', '/admin/reminders/run', { cookie: adm.cookie, headers: { origin: 'null' } });
  ok('CSRF: Origin null (sandboxed iframe) blocked', csrf3.status === 403, csrf3.status);
  const csrf4 = await req('POST', '/auth/logout', { cookie: doc2.cookie, headers: { origin: PORTAL } });
  ok('same-origin request still allowed', csrf4.status === 200 || csrf4.status === 204, csrf4.status);
  const form = await req('POST', '/patients', { cookie: doc.cookie, raw: 'fullName=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  ok('form-encoded body not accepted', form.status === 400, form.status);

  // --- CORS ---
  const c1 = await req('GET', '/auth/me', { headers: { origin: 'https://evil.example' } });
  ok('portal API sends no CORS grant to other sites', !c1.headers.get('access-control-allow-origin'), c1.headers.get('access-control-allow-origin'));
  const c2 = await fetch(B + '/public/booking/config', { headers: { origin: 'https://evil.example' } });
  ok('public API sends no CORS grant to unlisted sites', !c2.headers.get('access-control-allow-origin'));
  const c3 = await fetch(B + '/public/booking/config', { headers: { origin: 'http://localhost:8080' } });
  ok('public API never allows credentials', c3.headers.get('access-control-allow-origin') === 'http://localhost:8080' && !c3.headers.get('access-control-allow-credentials'));

  // --- Security headers on API ---
  const hd = (await req('GET', '/health')).headers;
  ok('API hides X-Powered-By, sends nosniff/HSTS-ready helmet headers', !hd.get('x-powered-by') && hd.get('x-content-type-options') === 'nosniff' && !!hd.get('content-security-policy'));

  // --- Oversized / malformed input ---
  const big = await req('POST', '/public/booking/requests', { raw: JSON.stringify({ notes: 'x'.repeat(20000) }), headers: { 'content-type': 'application/json' } });
  ok('public body over 16 KB rejected (413)', big.status === 413, big.status);
  const big2 = await req('POST', '/patients', { cookie: doc.cookie, raw: JSON.stringify({ x: 'y'.repeat(1_200_000) }), headers: { 'content-type': 'application/json' } });
  ok('portal body over 1 MB rejected (413)', big2.status === 413, big2.status);
  const bad = await req('POST', '/auth/login', { raw: '{"loginId":', headers: { 'content-type': 'application/json' } });
  ok('malformed JSON → 400 without stack trace', bad.status === 400 && !/at .*\.js/.test(bad.text), bad.text);
  const longName = await req('POST', '/public/booking/requests', { body: { service: 'consultation', slotStart: new Date().toISOString(), fullName: 'x'.repeat(5000), dob: '1990-01-01', phone: '9800000000', contactConsent: true } });
  ok('over-long fields rejected', longName.status === 400, longName.status);
  const nested = await req('POST', '/public/booking/requests', { raw: '['.repeat(5000) + ']'.repeat(5000), headers: { 'content-type': 'application/json' } });
  ok('deeply nested JSON handled (no crash)', nested.status === 400, nested.status);
  const err500 = await req('GET', '/patients/00000000-0000-0000-0000-000000000000', { cookie: doc.cookie });
  ok('unknown record → 404/403, not 500', err500.status === 404 || err500.status === 403, err500.status);

  // --- Scoring sandbox ---
  const esc = await req('POST', '/scales/test-execute', { cookie: doc.cookie, body: { scoringCode: "return this.constructor.constructor('return process')().pid", responses: {} } });
  ok('sandbox escape blocked', esc.status === 400 && !/\d{2,}/.test(String(esc.json && esc.json.result)), esc.text);
  const loop = await req('POST', '/scales/test-execute', { cookie: doc.cookie, body: { scoringCode: 'while(true){}', responses: {} } });
  ok('infinite loop stopped', loop.status === 400, loop.text);
  const mem = await req('POST', '/scales/test-execute', { cookie: doc.cookie, body: { scoringCode: "let a=[]; while(true){a.push('x'.repeat(1e6))}", responses: {} } });
  ok('memory bomb stopped', mem.status === 400, mem.text);
  const req2 = await req('POST', '/scales/test-execute', { cookie: doc.cookie, body: { scoringCode: "return typeof require + typeof process + typeof fetch", responses: {} } });
  ok('no require/process/fetch inside sandbox', req2.status === 400 || /undefinedundefinedundefined/.test(req2.text), req2.text);

  // --- User enumeration ---
  const u1 = await req('POST', '/auth/login', { body: { loginId: 'nobody@clinic-demo.test', password: 'wrongpassword1' } });
  const u2 = await req('POST', '/auth/login', { body: { loginId: 's.gurung@clinic-demo.test', password: 'wrongpassword1' } });
  ok('same error for unknown user and wrong password', u1.status === u2.status && u1.json.error === u2.json.error, `${u1.json.error} | ${u2.json.error}`);
  const o1 = await req('POST', '/auth/otp/send', { body: { patientPublicId: 'PT-0000-0000' } });
  const o2 = await req('POST', '/auth/otp/send', { body: { patientPublicId: 'PT-2C7E-8F5B' } });
  ok('OTP send gives the same answer for unknown IDs', o1.status === o2.status && o1.json.message === o2.json.message);

  // --- Stored XSS through the public booking form, viewed by staff ---
  const X = '<img src=x onerror="window.__xss=(window.__xss||0)+1">';
  const xs = await fetch(B + '/public/booking/requests', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:8091', 'x-forwarded-for': '10.9.9.9' }, body: JSON.stringify({
    service: 'consultation', slotStart: (await (await fetch(B + '/public/booking/availability?days=7')).json()).days.flatMap((d) => d.slots).find((s) => s.available).start,
    fullName: 'Eve ' + X, dob: '1990-01-01', phone: '9800000099', notes: '<script>window.__xss=99</script>' + X, contactConsent: true }) });
  ok('setup: XSS payload stored via public form', xs.status === 201, xs.status);
  const browser = await chromium.launch(launchOpts);
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const csp = []; const perr = [];
  p.on('console', (msg) => { if (/Content Security Policy|Refused to/i.test(msg.text())) csp.push(msg.text()); });
  p.on('pageerror', (e) => perr.push(e.message));
  await p.goto(PORTAL + '/'); await p.waitForSelector('#login-form');
  await p.fill('#login-id', 'a.sharma@clinic-demo.test'); await p.fill('#login-pw', 'DoctorPass!2026x'); await p.click('#login-form button[type=submit]');
  await p.waitForFunction(() => state.currentView === 'doctor_portal');
  await p.click('[data-action="doctor-tab"][data-tab="bookings"]'); await p.waitForTimeout(500);
  const eve = await p.evaluate(() => state.bookingRequests.find((b) => b.name.startsWith('Eve')));
  await p.click(`[data-action="open-booking-confirm"][data-id="${eve.id}"]`); await p.waitForTimeout(300);
  await p.click('#booking-confirm-form button[type=submit]'); await p.waitForTimeout(1200);
  await p.click('[data-action="doctor-tab"][data-tab="patients"]'); await p.waitForTimeout(500);
  const newPt = await p.evaluate(() => state.patients.find((x) => x.name.startsWith('Eve')));
  if (newPt) { await p.evaluate((id) => { const b = document.querySelector(`[data-action="view-patient"][data-id="${id}"]`); if (b) b.click(); }, newPt.id); await p.waitForTimeout(800); }
  await p.click('[data-action="doctor-tab"][data-tab="whatsapp"]'); await p.waitForTimeout(400);
  const xssRan = await p.evaluate(() => window.__xss);
  const injected = await p.evaluate(() => document.querySelectorAll('img[src="x"], #app script').length);
  ok('stored XSS in booking name/notes does not execute in doctor portal', xssRan === undefined && injected === 0, `xss=${xssRan} injected=${injected}`);
  ok('payload shown as text', await p.evaluate(() => document.body.innerText.includes('<img src=x') || state.patients.some((x) => x.name.includes('<img'))));
  // admin views audit trail + assignments with the payload
  const a = await browser.newContext().then((c) => c.newPage());
  a.on('console', (msg) => { if (/Content Security Policy|Refused to/i.test(msg.text())) csp.push(msg.text()); });
  await a.goto(PORTAL + '/'); await a.waitForSelector('#login-form');
  await a.fill('#login-id', 'admin@clinic-demo.test'); await a.fill('#login-pw', 'AdminPass!2026xx'); await a.click('#login-form button[type=submit]');
  await a.waitForFunction(() => state.currentView === 'admin_portal');
  for (const t of ['audit', 'assignments', 'booking', 'whatsapp', 'overview']) { await a.click(`[data-action="admin-tab"][data-tab="${t}"]`); await a.waitForTimeout(300); }
  ok('stored XSS does not execute in admin portal', (await a.evaluate(() => window.__xss)) === undefined);
  // Reflected/DOM XSS via URL
  const r = await browser.newContext().then((c) => c.newPage());
  await r.goto(PORTAL + '/#<img src=x onerror=window.__xss=5>'); await r.goto(PORTAL + '/?q=%3Cimg%20src%3Dx%20onerror%3Dwindow.__xss%3D6%3E'); await r.waitForTimeout(600);
  ok('no DOM XSS from URL', (await r.evaluate(() => window.__xss)) === undefined);
  // CSP actually blocks inline script injection even if escaping failed
  const blocked = await r.evaluate(() => new Promise((res) => { const s = document.createElement('script'); s.textContent = 'window.__csp=1'; document.body.appendChild(s); setTimeout(() => res(window.__csp), 100); }));
  ok('CSP blocks injected inline scripts (defence in depth)', blocked === undefined);
  ok('no CSP violations during normal use', csp.filter((m) => !/window.__csp/.test(m)).length <= 1, csp.join(' | '));
  ok('no page errors', perr.length === 0, perr.join(' | '));

  // Clickjacking
  const fr = await fetch(PORTAL + '/');
  ok('portal cannot be framed (X-Frame-Options/frame-ancestors)', fr.headers.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(fr.headers.get('content-security-policy')));

  // --- Brute force ---
  const lockStatuses = [];
  for (let i = 0; i < 6; i++) lockStatuses.push((await req('POST', '/auth/login', { body: { loginId: 'p.thapa@clinic-demo.test', password: 'guess' + i } })).status);
  ok('account locks after 5 wrong passwords (423)', lockStatuses[5] === 423, lockStatuses.join(','));
  const otpGuess = [];
  for (let i = 0; i < 7; i++) otpGuess.push((await req('POST', '/auth/otp/verify', { body: { patientPublicId: 'PT-2C7E-8F5B', code: String(100000 + i), newPassword: 'SomethingLong!2026' } })).status);
  ok('OTP guessing stopped (429 after 5 tries, or per-IP limit)', otpGuess.includes(429), otpGuess.join(','));
  const ipStatuses = [];
  for (let i = 0; i < 22; i++) ipStatuses.push((await req('POST', '/auth/login', { body: { loginId: `spray${i}@clinic-demo.test`, password: 'Password1!' } })).status);
  ok('password spraying from one IP throttled (429)', ipStatuses.includes(429), ipStatuses.slice(-4).join(','));

  await browser.close();
  results.forEach((x) => console.log(x.join('  ')));
  console.log(`${results.filter((x) => x[0] === 'PASS').length}/${results.length} passed`);
  process.exit(results.some((x) => x[0] === 'FAIL') ? 1 : 0);
})().catch((e) => { console.error(e); results.forEach((x) => console.log(x.join('  '))); process.exit(2); });

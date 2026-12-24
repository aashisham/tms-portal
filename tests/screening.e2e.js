// Screening tools, end to end: admin adds a tool, doctor sends it, patient answers, doctor decides what is shared.
// Run against a freshly started stack with the demo data, before security.e2e.js (that suite uses up the sign-in limits).
const { chromium } = require('playwright');
const fs = require('fs');
const PORTAL = (process.env.PORTAL_URL || 'http://localhost:8080').replace(/\/$/, '');
const B = PORTAL + '/api/v1';
const API_LOG = process.env.API_LOG || 'api.log';
const SHOTS = process.env.SCREENSHOT_DIR;
const results = []; const ok = (n, c, x) => results.push([c ? 'PASS' : 'FAIL', n, x === undefined ? '' : String(x).slice(0, 300)]);
async function req(method, path, { body, cookie } = {}) {
  const headers = {}; if (body !== undefined) headers['content-type'] = 'application/json'; if (cookie) headers.cookie = cookie;
  const r = await fetch(B + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const login = async (loginId, password) => (await req('POST', '/auth/login', { body: { loginId, password } })).cookie;
const T = '/admin/screening-tools';
const X = '<img src=x onerror="window.__xss=1">';

(async () => {
  const adm = await login('admin@clinic-demo.test', 'AdminPass!2026xx');
  const doc = await login('a.sharma@clinic-demo.test', 'DoctorPass!2026x');
  const doc2 = await login('s.gurung@clinic-demo.test', 'DoctorPass!2026x');
  const PT = 'PT-8A4C-9E2D';
  await req('POST', '/auth/otp/send', { body: { patientPublicId: PT } });
  let code; // the log can take a moment to arrive
  for (let i = 0; i < 40 && !code; i++) {
    await new Promise((r) => setTimeout(r, 250));
    code = [...fs.readFileSync(API_LOG, 'utf8').matchAll(/to=PT-8A4C-9E2D template=portal_verification_code params=\["(\d{6})"\]/g)].pop();
  }
  await req('POST', '/auth/otp/verify', { body: { patientPublicId: PT, code: code && code[1], newPassword: 'PatientPass!2026' } });
  const pat = await login(PT, 'PatientPass!2026');
  const maya = (await req('GET', '/patients', { cookie: doc })).json.patients.find((p) => p.patient_public_id === PT).id;

  // --- Definitions are checked before they are saved ---
  const tpl = (await req('GET', T, { cookie: adm })).json.templates.map((t) => t.definition);
  const check = async (change, answers) => { const d = structuredClone(tpl[0]); change(d); return req('POST', T + '/check', { cookie: adm, body: { definition: d, answers } }); };
  const rejects = async (name, change, want) => { const r = await check(change); ok(`rejected: ${name}`, r.status === 400 && want.test(r.text), r.text); };
  for (const d of tpl) ok(`template ${d.code} is valid`, (await req('POST', T + '/check', { cookie: adm, body: { definition: d } })).status === 200);
  await rejects('gap between bands', (d) => { d.bands[1].min = 6; }, /Should start at 5/);
  await rejects('bands stop before the top score', (d) => { d.bands[4].max = 26; }, /Bands end at 26 but scores go from 0 to 27/);
  await rejects('duplicate question id', (d) => { d.questions[1].id = 'q1'; }, /used twice/);
  await rejects('misspelled field', (d) => { d.questions[0].txet = 'x'; }, /Unrecognized key/);
  await rejects('alert on an unknown question', (d) => { d.alerts[0].question = 'q99'; }, /not a multiple-choice question/);
  await rejects('alert that can never fire', (d) => { d.alerts[0].atLeast = 4; }, /Can never happen/);
  await rejects('optional scored question', (d) => { d.questions[0].required = false; }, /can be optional/);
  await rejects('scoring code field (definitions are never executed)', (d) => { d.scoringCode = 'return process.env'; }, /Unrecognized key/);
  const zeros = Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['q' + (i + 1), 0]));
  for (const [total, label] of [[0, 'None to minimal'], [4, 'None to minimal'], [5, 'Mild'], [9, 'Mild'], [10, 'Moderate'], [14, 'Moderate'], [15, 'Moderately severe'], [19, 'Moderately severe'], [20, 'Severe'], [27, 'Severe']]) {
    const a = { ...zeros }; let left = total; for (const k of Object.keys(a)) { a[k] = Math.min(3, left); left -= a[k]; }
    const r = (await check(() => {}, a)).json.result;
    ok(`PHQ-9 total ${total} is ${label}`, r.total === total && r.band.label === label, JSON.stringify(r));
  }
  const rev = await check((d) => {
    d.multiplier = 2; d.questions[0].options = [3, 2, 1, 0].map((value) => ({ label: 'o' + value, value }));
    d.bands.forEach((b, i) => { b.min = [0, 10, 20, 30, 40][i]; b.max = [9, 19, 29, 39, 54][i]; });
    d.subscales = [{ id: 's', name: 'Sub', questions: ['q1', 'q2'] }];
  }, zeros);
  ok('reverse scoring, multiplier and subscale', rev.json.result && rev.json.result.total === 6 && rev.json.result.subscales[0].score === 6 && rev.json.result.subscales[0].max === 12, rev.text);

  // --- Admin UI: add, test, save, switch on ---
  const browser = await chromium.launch({ args: ['--no-sandbox'], ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  const errors = [];
  const open = async (id, pw, view, viewport) => {
    const p = await (await browser.newContext({ viewport })).newPage();
    p.setDefaultTimeout(10000);
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (m) => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) errors.push(m.text()); });
    await p.goto(PORTAL + '/'); await p.fill('#login-id', id); await p.fill('#login-pw', pw); await p.click('#login-form button[type=submit]');
    await p.waitForFunction((v) => state.currentView === v, view);
    return p;
  };
  const wide = { width: 1360, height: 900 };
  const shot = (p, n, opts) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${n}.png`, ...opts }) : null);
  const clickQ = (p, q, n) => p.click(`input[name="sc_${q}"][value="${n}"]`);
  const a = await open('admin@clinic-demo.test', 'AdminPass!2026xx', 'admin_portal', wide);
  await a.click('[data-action="admin-tab"][data-tab="screening"]');
  await a.click('text=Start from PHQ-9');
  await a.evaluate(() => { const t = document.getElementById('sc-code'); t.value = t.value.replace('"min": 5', '"min": 6'); t.dispatchEvent(new Event('input', { bubbles: true })); });
  await a.click('[data-action="sc-save"]');
  await a.waitForSelector('text=bands, item 2: Should start at 5');
  ok('admin sees where the mistake is', true);
  await a.evaluate(() => { const t = document.getElementById('sc-code'); t.value = t.value.replace('"min": 6', '"min": 5'); t.dispatchEvent(new Event('input', { bubbles: true })); });
  await a.click('[data-action="sc-check"]'); await a.waitForSelector('#sc-try-form');
  await a.evaluate(() => { document.getElementById('sc-code').scrollTop = 820; }); await shot(a, 'screening-1-admin-code');
  for (let i = 1; i <= 9; i++) await clickQ(a, 'q' + i, i === 9 ? 0 : 1);
  await a.click('#sc-try-form button[type=submit]'); await a.waitForSelector('#sc-try-result');
  ok('admin preview shows score and interpretation', /8 of 27\s+Mild/.test((await a.innerText('#sc-try-result')).replace(/\n/g, ' ')));
  await a.click('[data-action="sc-save"]'); await a.waitForSelector('[data-sc-tool="PHQ9"]');
  const toolId = (await req('GET', T, { cookie: adm })).json.tools[0].id;
  ok('new tool is not offered to doctors yet', (await req('GET', '/screening', { cookie: doc })).json.tools.length === 0);
  ok('doctor cannot send a switched-off tool', (await req('POST', `/screening/patients/${maya}/assign`, { cookie: doc, body: { toolId } })).status === 404);
  await a.click('[data-sc-tool="PHQ9"] [data-action="sc-available"]'); await a.waitForSelector('text=Available to doctors');
  ok('duplicate code refused', (await req('POST', T, { cookie: adm, body: { definition: tpl[0] } })).status === 409);

  // --- Nothing reaches the patient before the doctor decides ---
  ok('patient sees nothing before the doctor sends it', JSON.stringify((await req('GET', '/me/portal/screenings', { cookie: pat })).json) === '{"toAnswer":[],"answered":[]}');

  // --- Doctor sends it ---
  const d = await open('a.sharma@clinic-demo.test', 'DoctorPass!2026x', 'doctor_portal', wide);
  await d.click(`[data-action="open-patient"][data-id="${maya}"]`);
  await d.click('[data-action="patient-detail-tab"][data-tab="screening"]');
  await d.fill('#sc-assign-form [name=note]', 'Please fill this in before your next session. ' + X);
  await d.click('#sc-assign-form button[type=submit]'); await d.waitForSelector('text=Waiting for patient');
  const id = (await req('GET', '/screening', { cookie: doc })).json.assignments[0].id;
  ok('same tool cannot wait twice', (await req('POST', `/screening/patients/${maya}/assign`, { cookie: doc, body: { toolId } })).status === 409);

  // --- Access control ---
  const review = { share: true, shareScore: true, patientMessage: 'hello there' };
  ok('other doctor cannot send to this patient', (await req('POST', `/screening/patients/${maya}/assign`, { cookie: doc2, body: { toolId } })).status === 403);
  ok('other doctor does not see it', (await req('GET', '/screening', { cookie: doc2 })).json.assignments.length === 0);
  ok('other doctor cannot withdraw it', (await req('POST', `/screening/assignments/${id}/withdraw`, { cookie: doc2 })).status === 404);
  ok('doctor cannot review before it is answered', (await req('POST', `/screening/assignments/${id}/review`, { cookie: doc, body: review })).status === 404);
  const codes = async (cookie, list) => (await Promise.all(list.map(([m, p, body]) => req(m, p, { cookie, body })))).map((r) => r.status);
  const all = [['GET', T], ['POST', T, {}], ['PUT', `${T}/${toolId}`, {}], ['POST', `${T}/${toolId}/availability`, { available: false }], ['GET', '/screening'], ['POST', `/screening/assignments/${id}/review`, review], ['GET', '/me/portal/screenings'], ['POST', `/me/portal/screenings/${id}/submit`, { answers: {} }]];
  ok('signed-out requests refused', (await codes(undefined, all)).every((s) => s === 401));
  ok('patient cannot use admin or doctor routes', (await codes(pat, all.slice(0, 6))).every((s) => s === 403));
  ok('doctor cannot use admin or patient routes', (await codes(doc, [...all.slice(0, 4), ...all.slice(6)])).every((s) => s === 403));
  ok('admin cannot use doctor or patient routes', (await codes(adm, all.slice(4))).every((s) => s === 403));

  // --- Patient answers ---
  const before = await req('GET', '/me/portal/screenings', { cookie: pat });
  ok('questions reach the patient without scores, bands or alerts', before.json.toAnswer.length === 1 && !/"value"|bands|clinician|alerts|Moderately/.test(before.text), before.text);
  const submit = (answers) => req('POST', `/me/portal/screenings/${id}/submit`, { cookie: pat, body: { answers } });
  ok('missing answer refused', (await submit({ q1: 1 })).status === 400);
  ok('made-up option refused', (await submit({ ...zeros, q3: 9 })).status === 400);
  const p = await open(PT, 'PatientPass!2026', 'patient_portal', { width: 390, height: 844 });
  await shot(p, 'screening-2-patient-home', { fullPage: true });
  await p.click('[data-action="sc-open"]');
  for (let i = 1; i <= 8; i++) await clickQ(p, 'q' + i, 1);
  // A dropped connection must not lose the answers.
  await clickQ(p, 'q9', 1);
  await p.route('**/submit', (r) => r.abort()); await p.click('#sc-answer-form button[type=submit]'); await p.waitForSelector('text=Cannot reach the server');
  ok('answers survive a failed send', (await p.locator('#sc-answer-form input:checked').count()) === 9);
  await shot(p, 'screening-3-patient-form');
  await p.unroute('**/submit'); await p.click('#sc-answer-form button[type=submit]');
  await p.waitForSelector('[role=alert]:has-text("Your doctor has been alerted")');
  ok('patient sees crisis guidance after a self-harm answer', true);
  ok('cannot answer twice', (await submit(zeros)).status === 409);
  const hidden = await req('GET', '/me/portal/screenings', { cookie: pat });
  ok('result hidden from the patient until shared', hidden.json.answered[0].shared === null && !/total|Mild|clinician/.test(hidden.text), hidden.text);
  ok('result absent from the rest of the portal data', !/PHQ|screening/i.test((await req('GET', '/me/portal', { cookie: pat })).text));
  const alerts = (await req('GET', '/safety-alerts', { cookie: doc })).json.alerts.filter((x) => /PHQ-9 item 9/.test(x.trigger_summary));
  ok('one CRITICAL safety alert for the primary doctor', alerts.length === 1 && alerts[0].severity === 'CRITICAL', alerts.length);

  // --- A new version does not change what was already sent ---
  const v2 = structuredClone(tpl[0]); v2.name = 'Changed name'; v2.bands[1].label = 'Changed';
  ok('edit saves version 2', (await req('PUT', `${T}/${toolId}`, { cookie: adm, body: { definition: v2 } })).json.version === 2);
  const kept = (await req('GET', '/screening', { cookie: doc })).json.assignments[0];
  ok('answered questionnaire keeps its version', kept.version_no === 1 && kept.name === tpl[0].name && kept.result.total === 9 && kept.result.band.label === 'Mild', kept.name);

  // --- Doctor reviews: private first, then shared, then hidden again ---
  await d.click('[data-action="doctor-tab"][data-tab="screening"]'); await d.waitForSelector('text=Ready for your review (1)');
  await d.click('[data-action="sc-review"]'); await d.waitForSelector('#sc-review-form');
  await shot(d, 'screening-4-doctor-review');
  ok('no suggested patient wording after a critical answer', (await d.inputValue('#sc-review-form [name=patientMessage]')) === '');
  await d.check('#sc-review-form [name=share][value=no]'); await d.fill('#sc-review-form [name=clinicianNote]', 'SECRET-NOTE'); await d.click('#sc-review-form button[type=submit]');
  await d.waitForSelector('text=Reviewed, not shared');
  ok('kept private: patient still sees nothing', (await req('GET', '/me/portal/screenings', { cookie: pat })).json.answered[0].shared === null);
  await d.click('[data-action="sc-review"]'); await d.check('#sc-review-form [name=share][value=yes]');
  await d.fill('#sc-review-form [name=patientMessage]', 'We will talk about sleep at your next visit. ' + X); await d.click('#sc-review-form button[type=submit]');
  await d.waitForSelector('text=Shared with patient');
  const shared = await req('GET', '/me/portal/screenings', { cookie: pat });
  ok('shared without score: message only', /talk about sleep/.test(shared.json.answered[0].shared.message) && shared.json.answered[0].shared.score === null && !/SECRET-NOTE|"total"|clinician/.test(shared.text), shared.text);
  await req('POST', `/screening/assignments/${id}/review`, { cookie: doc, body: { ...review, patientMessage: 'We will talk about sleep at your next visit.' } });
  const withScore = (await req('GET', '/me/portal/screenings', { cookie: pat })).json.answered[0].shared.score;
  ok('shared with score', withScore && withScore.total === 9 && withScore.label === 'Mild', JSON.stringify(withScore));
  await p.reload(); await p.waitForSelector('text=Result shared by your doctor');
  await shot(p, 'screening-5-patient-result', { fullPage: true });
  await req('POST', `/screening/assignments/${id}/review`, { cookie: doc, body: { share: false } });
  ok('doctor can stop sharing', (await req('GET', '/me/portal/screenings', { cookie: pat })).json.answered[0].shared === null);
  ok('sharing needs a message', (await req('POST', `/screening/assignments/${id}/review`, { cookie: doc, body: { share: true, patientMessage: ' ' } })).status === 400);

  // --- Another patient's questionnaire ---
  const rohan = (await req('GET', '/patients', { cookie: doc })).json.patients.find((x) => x.patient_public_id === 'PT-3B9F-4D7A').id;
  const other = (await req('POST', `/screening/patients/${rohan}/assign`, { cookie: doc, body: { toolId } })).json.id;
  ok("patient cannot see or answer another patient's questionnaire", (await req('GET', '/me/portal/screenings', { cookie: pat })).json.toAnswer.length === 0 && (await req('POST', `/me/portal/screenings/${other}/submit`, { cookie: pat, body: { answers: zeros } })).status === 404);

  // --- Withdraw, simultaneous sends, audit ---
  const again = await Promise.all([1, 2, 3].map(() => req('POST', `/screening/patients/${maya}/assign`, { cookie: doc, body: { toolId, dueDate: '2030-01-15' } })));
  ok('simultaneous sends create one questionnaire', again.map((r) => r.status).sort().join() === '201,409,409', again.map((r) => r.status).join());
  const id2 = again.find((r) => r.status === 201).json.id;
  const due = (await req('GET', '/me/portal/screenings', { cookie: pat })).json.toAnswer[0];
  ok('new send uses the new version, due date intact', due.name === 'Changed name' && due.dueDate === '2030-01-15', due.dueDate);
  await req('POST', `/screening/assignments/${id2}/withdraw`, { cookie: doc });
  ok('withdrawn questionnaire disappears', (await req('GET', '/me/portal/screenings', { cookie: pat })).json.toAnswer.length === 0);
  ok('withdrawn questionnaire cannot be answered', (await req('POST', `/me/portal/screenings/${id2}/submit`, { cookie: pat, body: { answers: zeros } })).status === 404);
  const logs = (await req('GET', '/admin/audit-logs', { cookie: adm })).json.auditLogs.filter((l) => /^SCREENING/.test(l.action));
  ok('every step audited, without results', ['TOOL_CREATED', 'TOOL_UPDATED', 'TOOL_ENABLED', 'ASSIGNED', 'SUBMITTED', 'RESULT_SHARED', 'RESULT_KEPT_PRIVATE', 'WITHDRAWN'].every((x) => logs.some((l) => l.action === 'SCREENING_' + x)) && !/Mild|SECRET|\/27|\b9\b/.test(JSON.stringify(logs.map((l) => l.detail)).replace(/PHQ-9/g, "")));
  await a.click('[data-action="admin-tab"][data-tab="screening"]'); await a.waitForSelector('text=version 2');
  ok('no script injection in any portal', (await Promise.all([a, d, p].map((x) => x.evaluate(() => window.__xss)))).every((x) => x === undefined));
  ok('no page errors', errors.filter((e) => !/ERR_FAILED/.test(e)).length === 0, errors.join(' | '));

  await browser.close();
  results.forEach((x) => console.log(x.join('  ')));
  console.log(`${results.filter((x) => x[0] === 'PASS').length}/${results.length} passed`);
  process.exit(results.some((x) => x[0] === 'FAIL') ? 1 : 0);
})().catch((e) => { console.error(e); results.forEach((x) => console.log(x.join('  '))); process.exit(2); });

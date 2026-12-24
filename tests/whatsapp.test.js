// Checks what is sent to Meta, against a stand-in for Meta's server. No database, no real messages.
// Run after `npm run build` in backend:  node tests/whatsapp.test.js
const assert = require('assert');
const { spawnSync } = require('child_process');

const base = {
  DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', DATABASE_CA_CERT: '', OTP_PEPPER: 'x'.repeat(40),
  CORS_ORIGIN: 'https://portal.example', BOOKING_ALLOWED_ORIGINS: 'https://portal.example',
  WHATSAPP_API_URL: 'https://graph.facebook.com/v26.0',
};
const modes = {
  live: { NODE_ENV: 'staging', WHATSAPP_PHONE_NUMBER_ID: '111', WHATSAPP_ACCESS_TOKEN: 'test-token' },
  log: { NODE_ENV: 'staging', WHATSAPP_PHONE_NUMBER_ID: '', WHATSAPP_ACCESS_TOKEN: '' },
  production: { NODE_ENV: 'production', WHATSAPP_PHONE_NUMBER_ID: '', WHATSAPP_ACCESS_TOKEN: '' },
};

if (!process.argv[2]) {
  let failed = 0;
  for (const [mode, env] of Object.entries(modes)) {
    const run = spawnSync(process.execPath, [__filename, mode], { env: { ...process.env, ...base, ...env }, encoding: 'utf8' });
    process.stdout.write(run.stdout + run.stderr);
    failed += run.status === 0 ? 0 : 1;
  }
  process.exit(failed ? 1 : 0);
}

const { pool } = require('../backend/dist/db/pool.js');
pool.query = async () => ({ rows: [] });
const wa = require('../backend/dist/services/whatsapp.js');
const logs = [];
for (const k of ['info', 'error']) console[k] = (...a) => logs.push(a.join(' '));
let calls = [];
let reply = () => new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 });
global.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization }); return reply(); };
const send = (templateName, parameters, to = '9812345678') =>
  wa.sendApprovedWhatsAppTemplate({ to, patientPublicId: 'PT-TEST', templateName, parameters, bodyPreview: 'x' });
const ok = (name) => console.log(`PASS  ${name}`);

(async () => {
  if (process.argv[2] === 'live') {
    for (const [typed, want] of Object.entries({
      '9812345678': '9779812345678', '09812345678': '9779812345678', '+977 98-1234-5678': '9779812345678',
      '9779812345678': '9779812345678', '00977 9812345678': '9779812345678', '+91 9812345678': '919812345678',
      '+1 415 555 0100': '14155550100',
    })) assert.equal(wa.toWhatsAppNumber(typed), want, typed);
    ok('phone numbers get the right country code');

    assert.equal((await send('portal_verification_code', ['123456'])).status, 'SENT');
    const code = [{ type: 'text', text: '123456' }];
    assert.equal(calls[0].url, 'https://graph.facebook.com/v26.0/111/messages');
    assert.equal(calls[0].auth, 'Bearer test-token');
    assert.equal(calls[0].body.to, '9779812345678');
    assert.deepEqual(calls[0].body.template, { name: 'portal_verification_code', language: { code: 'en' }, components: [
      { type: 'body', parameters: code }, { type: 'button', sub_type: 'url', index: '0', parameters: code }] });
    ok('sign-in code is sent in the text and the copy button');

    await send('booking_received', ['BK-1', 'Tue']);
    await send('postponement_update', []);
    assert.deepEqual(calls[1].body.template.components.map((c) => [c.type, c.parameters.length]), [['body', 2]]);
    assert.equal('components' in calls[2].body.template, false);
    ok('other messages have no button, and no empty parts');

    assert.equal(logs.some((l) => l.includes('123456')), false);
    ok('codes are not logged once WhatsApp is connected');

    reply = () => new Response(JSON.stringify({ error: { code: 131030, message: 'Recipient +9779812345678 not in allowed list' } }), { status: 400 });
    assert.equal((await send('appointment_reminder', ['Tue'])).status, 'FAILED');
    reply = () => new Response('<html>', { status: 502 });
    assert.equal((await send('appointment_reminder', ['Tue'])).status, 'FAILED');
    assert.ok(logs.some((l) => l.includes('131030') && l.includes('not in allowed list')), logs.join());
    assert.equal(logs.some((l) => l.includes('9812345678')), false);
    ok("a refusal logs Meta's reason without the phone number");
  } else {
    await send('portal_verification_code', ['123456']);
    assert.equal(calls.length, 0);
    const shown = logs.some((l) => l.includes('123456'));
    assert.equal(shown, process.argv[2] === 'log');
    ok(shown ? 'staging without keys shows the code in the log' : 'production never shows the code in the log');
  }
  process.exit(0);
})().catch((e) => { console.log(`FAIL  ${e.message}`); process.exit(1); });

// Collects the static site into dist/ for Cloudflare, with the same headers nginx sends.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(root, 'public'), dist, { recursive: true });
fs.copyFileSync(path.join(root, '../booking-widget/booking-widget.js'), path.join(dist, 'booking-widget.js'));

const conf = fs.readFileSync(path.join(root, 'security-headers.conf'), 'utf8');
const headers = [...conf.matchAll(/^add_header (\S+) "([^"]*)" always;/gm)].map(([, name, value]) => `  ${name}: ${value}`);
if (!headers.some((h) => h.includes('Content-Security-Policy'))) throw new Error('No CSP found in security-headers.conf');
const cached = (p, value) => [p, '  ! Cache-Control', `  Cache-Control: ${value}`];
fs.writeFileSync(path.join(dist, '_headers'), [
  '/*', ...headers, '  Strict-Transport-Security: max-age=31536000', '  Cache-Control: no-store',
  ...cached('/vendor/*', 'public, max-age=86400'),
  ...cached('/fonts/*', 'public, max-age=86400'),
  // Loaded by the clinic's website, which is another origin.
  ...cached('/booking-widget.js', 'public, max-age=600'), '  Cross-Origin-Resource-Policy: cross-origin',
].join('\n') + '\n');
console.log('Cloudflare site written to frontend/dist');

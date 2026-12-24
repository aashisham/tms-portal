# Security

## Reporting a problem
Please do not open a public issue for security problems. Email the clinic's technical contact (or the repository owner) with the details, and allow time for a fix before sharing them.

## What protects the portal

| Area | Control |
|---|---|
| Passwords | Salted scrypt hashes; same error and timing for unknown users and wrong passwords |
| Sessions | Random opaque token in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` outside development); stored hashed; revoked instantly when portal access is turned off |
| Brute force | Account lock after 5 wrong passwords (15 min); 20 failed sign-ins per IP per 15 min; OTP: 5 guesses per code, 3 codes per 15 min and 10 per day per patient, 15 OTP calls per IP per 15 min |
| Access control | Role checks on every route (patient / doctor / admin); doctors only see assigned patients; admins cannot open clinical records |
| Injection | Parameterised SQL everywhere; every request body validated with zod (unknown fields dropped, sizes capped) |
| XSS | All user text escaped before rendering; strict Content-Security-Policy (`script-src 'self'`, no inline scripts, no third-party scripts) as a second layer |
| CSRF | `SameSite=Strict` cookie plus an Origin / `Sec-Fetch-Site` check on every state-changing request |
| CORS | Portal API answers only its own origin; the public booking API only the listed website origins, never with cookies |
| Clinician scoring code | Runs in a QuickJS WebAssembly sandbox (200 ms or a fixed step limit, 32 MB hard ceiling), no Node APIs |
| Screening tools | Definitions are validated data, never executed. Patients receive questions only, and a result only after a treating doctor shares it. Admins manage tools but cannot see answers or results; audit entries leave them out |
| Public booking form | 5 submissions per hour per IP, honeypot field, 16 KB body limit, slot checked under a lock |
| Headers | CSP, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, Permissions-Policy, COOP; nginx hides its version; dotfiles blocked |
| Audit | Append-only `audit_logs` (UPDATE/DELETE/TRUNCATE blocked by triggers) |
| Supply chain | No CDN scripts at runtime; lockfiles committed; `npm audit` in CI; Dependabot for npm, Docker and Actions |
| Startup checks | In `staging`/`production` the API refuses to start with a weak `OTP_PEPPER`, a placeholder database password, or non-HTTPS origins |

## Automated security tests
`tests/security.e2e.js` attacks a running stack with demo data and checks 49 things: SQL injection, stored and DOM XSS (payloads entered through the public booking form and viewed by doctors and admins), CSP enforcement, CSRF, CORS, unauthenticated access, role and cross-doctor access (IDOR), mass assignment, prototype pollution, brute force and password spraying, user enumeration, oversized and malformed input, sandbox escape / infinite loop / memory bomb, and clickjacking.

`tests/screening.e2e.js` covers the screening tools: definition checks, PHQ-9 score boundaries, access control for every route, what the patient can see at each step, and safety alerts.

Run both locally with `bash tests/run-security-tests.sh` (resets the local Docker database). CI runs it on every push.

## Deployment checklist
- [ ] `cp .env.example .env`; set `NODE_ENV=production`, a random `POSTGRES_PASSWORD` (`openssl rand -hex 24`) and `OTP_PEPPER` (`openssl rand -hex 32`). Never commit `.env`.
- [ ] Put the portal behind HTTPS (Caddy, Cloudflare, a load balancer). Then uncomment `Strict-Transport-Security` in `frontend/security-headers.conf`.
- [ ] `CORS_ORIGIN` = the portal's `https://` address; `BOOKING_ALLOWED_ORIGINS` = the website's `https://` addresses only.
- [ ] If another proxy sits in front of nginx, set `TRUST_PROXY_HOPS` and nginx `real_ip` so rate limits see the real client IP.
- [ ] Start without `docker-compose.demo.yml`. Delete the demo staff accounts you do not use, and create real ones with strong passwords.
- [ ] Do not publish port 5432 to the internet (it is bound to 127.0.0.1 by default).
- [ ] Encrypted, tested database backups.
- [ ] WhatsApp Business credentials set (otherwise messages are only logged, and in development and staging OTP codes are printed to the API log, so never use those settings with real patients).

## Known limitations (planned before storing real patient data)
- No TOTP MFA for staff yet.
- Clinical notes and personal details are not field-level encrypted (rely on disk/database encryption).
- The account lockout can be triggered on purpose to lock a known staff email for 15 minutes.
- The CSP allows inline `style=""` attributes (needed by the UI); scripts stay strictly same-origin.
- An independent penetration test and clinical safety sign-off are still required.

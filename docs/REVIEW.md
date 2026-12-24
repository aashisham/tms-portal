# Code review: errors found and changes made

Reviewed 2026-12-21. Every fix below is in this folder. The backend was built and exercised end-to-end against real PostgreSQL 16 + Redis (login, lockout, OTP, portal revocation, scoring, safety alerts, admin). The frontend was driven in headless Chrome through registration, diagnosis amendment, postponement, session logging, OTP and every tab, with no JavaScript errors.

## Frontend connected to the backend (round 2)

The original `frontend/index.html` made no API calls: it was an in-browser demo with a role picker instead of a login. It is now a real client of the API:

- **Real sign-in** (email or Patient ID + password, HttpOnly session cookie) and sign-out; the page restores the session on reload and returns to sign-in when the session ends or the doctor turns the portal OFF.
- **Patient portal activation** by WhatsApp code: request code → enter code + new password → signed in.
- All demo data removed from the page. Every list, chart and form now reads from and writes to the database; role-switch shortcuts removed.
- Rating-scale "Run scoring code" now runs in the server sandbox instead of `new Function()` in the browser.

New backend endpoints (all role-checked; doctors only reach assigned patients):

| Endpoint | Purpose |
|---|---|
| `GET /auth/me` | current user |
| `GET /patients/:id` | full chart (also writes `CLINICAL_RECORD_VIEWED` to the audit log) |
| `POST /patients/:id/diagnoses` | amend diagnosis (new version + new treatment plan, coil re-selected) |
| `POST /patients/:id/protocol` | switch normal / rapid |
| `POST /patients/:id/sessions` | book next session |
| `POST /patients/:id/sessions/record` | record a completed session (completes the booked one, rejects duplicates) |
| `POST /patients/:id/notes` | staff-only clinical note |
| `POST /patients/:id/export-audit` | audit the PDF export |
| `GET /postponements`, `POST /postponements/:id/decision` | doctor queue; approval moves the booked session, original date kept, PHI-free WhatsApp update if consented |
| `GET /messages` | WhatsApp log for the doctor's own patients |
| `GET /me/portal` | patient's own record (staff notes, observations and scores stripped) |
| `POST /me/portal/postponements` · `/check-ins` · `/adverse-effects` | patient actions; distress check-ins raise a CRITICAL alert, severe adverse effects a HIGH alert, routed to the primary doctor |
| `PUT /scales/:id` | save edited scoring code (test-run first) |
| `POST /admin/doctors`, `POST/DELETE /admin/assignments` | create doctor accounts, assign/unassign doctors |

Also: `SELF_CHECKIN` scale added to `seed.sql`; optional `database/demo_data.sql` with synthetic patients; DATE columns returned as plain `YYYY-MM-DD` (pg was shifting birthdays by a day across time zones); in development the mock WhatsApp sender prints the OTP to the API log.

Tested end to end in headless Chrome against PostgreSQL 16 + Redis: doctor login, postponement approval, session record/book/duplicate rejection, diagnosis amendment (MDD → OCD switches to H7), pace switch, notes, scale administration with alert, alert acknowledgement, patient registration, OTP activation, patient check-in / postponement / adverse effect, portal revocation logging the patient out, doctor isolation (Dr. Gurung gets 403 on Dr. Sharma's patient), admin stats / add doctor / audit trail, logout and reload. No JavaScript errors and no 5xx responses.

## Round 3: assignments, side-effect review, WhatsApp reminders

**Admin → Patient Assignments tab.** Lists every patient with their doctors. The admin can assign a doctor (optionally as primary), make another assigned doctor primary, or remove a doctor. Safeguards: a patient can never be left with no doctor (409); duplicate assignments are rejected; removing the primary doctor promotes the next one and moves the patient's open safety alerts to them. Removing a doctor immediately removes their access to that chart. Every change is audited.
API: `GET /admin/patients`, `POST /admin/assignments`, `POST /admin/assignments/primary`, `DELETE /admin/assignments/:patientId/:doctorId`.

**Doctor → Side-effect Reports tab** (with a badge for unreviewed reports) and review buttons on each patient's chart. The doctor picks an outcome (no action needed / follow-up arranged / protocol adjusted / escalated) and writes a note, which the patient sees under *Your reports* in their portal. Severe reports still raise a HIGH safety alert as before.
API: `GET /adverse-effects`, `POST /adverse-effects/:id/review`.

**WhatsApp reminders.** A background job sends one PHI-free `appointment_reminder` per booked session 24 h before it (configurable), in the clinic's time zone, only to consenting patients. It claims rows with `FOR UPDATE SKIP LOCKED` so running several API instances never double-sends; failed sends are retried on the next run; moving a session (approved postponement) re-arms its reminder. Booking a session sends `appointment_confirmed`. Admin button: *Send due appointment reminders now* (`POST /admin/reminders/run`).
Schema: `tms_sessions.reminder_sent_at` (+ `ALTER TABLE … ADD COLUMN IF NOT EXISTS` so `schema.sql` can be re-run on an existing database). New env vars: `CLINIC_TIMEZONE`, `REMINDER_LEAD_HOURS`, `REMINDER_INTERVAL_MINUTES`.

Tested in headless Chrome against PostgreSQL + Redis (and the round-2 end-to-end suite re-run with no failures): review saved and shown to the patient; a doctor can't review another doctor's patient (404); assignment add / primary change / removal, alert hand-over to the new primary, last-doctor removal blocked (409), duplicate blocked (409), doctors blocked from admin APIs (403), removed doctor loses chart access (403); reminders sent 3 then 0 on the second run, times shown in Nepal time.

## Round 7: final security review and release

**Dependencies.** `npm audit` found one high-severity issue (zod memory exhaustion); upgraded to zod 4 (code adjusted). Now 0 known vulnerabilities in the backend, frontend build tools and tests.

**Frontend.** The Tailwind Play CDN, Chart.js and Lucide CDN scripts and Google Fonts were replaced by a build step (`frontend/`, `npm run build`) that compiles Tailwind and self-hosts the libraries and fonts. The app script moved out of the HTML into `app.js`. This allows a strict Content-Security-Policy with no inline or third-party scripts.

**nginx.** Security headers were being dropped in locations with their own headers (nginx inheritance); they are now in one snippet included everywhere, with CSP, COOP and Permissions-Policy added, and the API's duplicate copies hidden. `X-Forwarded-For` is overwritten so clients can't spoof their IP past the rate limiter. Dotfiles are blocked.

**API.** CSRF Origin / `Sec-Fetch-Site` check on state-changing requests; credentialed CORS only for the portal's own origin; per-IP limits on sign-in (20 failures / 15 min) and OTP (15 / 15 min); daily OTP cap per patient; `Secure` cookies in staging too; startup refuses placeholder database passwords and non-HTTPS origins in production; global API limit raised to 1000 / 15 min so a clinic sharing one IP isn't throttled.

**Docker.** `POSTGRES_PASSWORD` is required (no default); demo data moved to `docker-compose.demo.yml`; pinned Node image and `npm ci`; the frontend image builds its own assets.

**Repository.** `.gitignore`, `.dockerignore`, GitHub Actions CI (build, audit, security suite), Dependabot, `SECURITY.md`, and `tests/security.e2e.js`.

Tested: Semgrep (community rules) with remaining findings reviewed as false positives; the 49-check attack suite passes both against the dev setup and against the real Docker Compose stack behind nginx; all earlier functional suites pass.

## Round 6: admin can customise booking slots

**Admin → Booking Slots tab.** The admin sets, without touching the server:
- weekly hours per day, with up to four opening periods a day (for example 9 to 1 and 2 to 6 around lunch), or closed;
- slot length, patients per slot, minimum notice and how far ahead patients can book;
- closed dates such as holidays, with an optional reason shown to patients;
- which services appear in the booking window;
- an on/off switch that pauses online booking (the website then asks patients to call).

*Preview this week* shows the next 7 days of slots with unsaved settings. The screen blocks overlapping or back-to-front times, warns about waiting requests whose time is no longer open, keeps unsaved edits when switching tabs, and every save is written to the audit trail with the fields that changed. API: `GET/PUT /admin/booking-settings`, `POST /admin/booking-settings/preview` (admins only; doctors get 403).

Settings are stored in a new single-row `booking_settings` table. The `BOOKING_*` values in `.env` are now only the starting point until an admin saves. API instances pick up a change within 15 seconds. The public API refuses requests while paused (503), for hidden services and for times outside the hours (400).

Tested in headless Chrome (24 checks), and the round 2, 3 and 4 suites re-run with no failures.

## Round 5: added to drraviraj.com.np

The widget now takes its look from CSS variables (`--tmsb-*`) that default to the website's theme: accent pink, brand purple, brown headings, Comfortaa and Inter, 8 px buttons. It also accepts `data-clinic` for a caption and `TMSBooking.open({ notes })` for prefilled notes. `BOOKING_CLOSE` now defaults to 18:00 to match the clinic's Sunday to Friday, 9 AM to 6 PM hours. The website changes are delivered separately (`ravi-portfolio-with-tms-booking.zip`, see its `docs/TMS_BOOKING.md`).

## Round 4: "Book now" widget for the clinic website

**Standalone package** in `booking-widget/`: `booking-widget.js` (one file, no dependencies, styles isolated in a Shadow DOM, drraviraj.com.np colours), `demo.html` and an install guide. One `<script>` tag on the existing website turns every element with `data-tms-book` into a booking button; `data-service="tms_ocd"` preselects a service. Three steps: service, then day and free slot (clinic time), then details with consent. The patient gets a `BK-XXXXXX` reference and, if they opt in, a `booking_received` WhatsApp. Keyboard accessible (focus trap, Esc closes), works on phones. nginx serves it at `/booking-widget.js`.

**Public API** at `/api/v1/public/booking/*` (config, availability, requests) with its own CORS policy limited to `BOOKING_ALLOWED_ORIGINS` and no cookies. It exposes only free/busy slots, never patient data. Spam and abuse limits: 5 submissions per hour per IP, a hidden honeypot field, slots validated against clinic hours, minimum notice and horizon, and an advisory lock so the last place in a slot can't be taken twice (409, and the widget sends the patient back to pick again). Pending requests hold their slot.

**Doctor → Website Bookings tab** (badge for waiting requests). *Confirm* registers the person as the doctor's patient with a provisional diagnosis and pace, books session #1 and sends the usual confirmation; it warns when an existing patient has the same date of birth and phone. *Decline* stores an internal note and sends the PHI-free `booking_update` template. API: `GET /booking-requests`, `POST /booking-requests/:id/confirm`, `POST /booking-requests/:id/decline`.

Schema: new `booking_requests` table. New env vars: `BOOKING_ALLOWED_ORIGINS`, `BOOKING_DAYS`, `BOOKING_OPEN`, `BOOKING_CLOSE`, `BOOKING_SLOT_MINUTES`, `BOOKING_SLOT_CAPACITY`, `BOOKING_MIN_NOTICE_HOURS`, `BOOKING_HORIZON_DAYS`. New WhatsApp templates to get approved: `booking_received` (reference, date/time), `booking_update` (reference).

Tested in headless Chrome with the demo page served from a separate origin (19 checks): booking end to end with reference and WhatsApp; the booked slot disappears; preselected service; Esc and Done close the window; a slot taken mid-form returns 409 and goes back to times; honeypot gives a fake reference and stores nothing; a website not on the allow-list is refused by CORS; mobile layout; doctor confirms (patient + session #1 at the right Nepal time, confirmation sent), declines, and can't confirm twice (409); the queue isn't readable from the website. Round 2 and 3 suites re-run with no failures.

## Backend fixes

### Critical
1. **Remote code execution through rating-scale scoring.** `services/scoring.ts` used Node's `vm` module, which Node itself documents as *not a security boundary*. Any doctor could run
   `responses.constructor.constructor("return process")()` and get the server's `process` object (verified: it returned the Node version and PID), i.e. full control of the server, database credentials and all patient data.
   → Replaced with a **QuickJS WebAssembly sandbox** (`quickjs-emscripten`): no shared objects (JSON in, JSON out), 200 ms CPU limit, 16 MB memory limit, stack limit, fresh instance per run. Infinite loops, memory bombs and stack overflows now return a 400 instead of hanging or crashing the API.
2. **Backend did not compile, so `docker compose up --build` failed.** `@types/express@5` was paired with `express@4` (`TS2345` in `patients.ts` and `scales.ts`). → Pinned `@types/express@^4.17.21`; added a `package-lock.json`.
3. **No one could log in.** The seed gives every account a placeholder hash (`$argon2id$demo_reset_via_cli`) but no CLI existed to set a password. → Added `src/scripts/set-password.ts` (see README).
4. **The API ignored your `.env`.** `docker-compose.yml` loaded `env_file: .env.example`, so the secrets you put in `.env` were never used by the backend. → Now loads `.env`.

### Security
5. Behind nginx, `trust proxy` was not set: every request looked like it came from nginx, so **all users shared one rate-limit bucket** (300 req/15 min for the whole clinic) and audit IP hashes were meaningless. → `app.set('trust proxy', TRUST_PROXY_HOPS)`.
6. Error handler sent raw error messages to clients (SQL errors, stack details) and turned validation failures into 500s. → Validation → 400 with field details, bad UUID → 400, duplicate → 409, malformed JSON → 400, unknown route → 404, real 500s return a generic message.
7. Login revealed whether a patient's portal was disabled *before* checking the password (account/status enumeration), and unknown IDs answered faster than known ones. → Password checked first; dummy Argon2 verify for unknown IDs.
8. OTP send returned 404 for unknown patient IDs (patient-ID enumeration). → Same generic response either way; also requires WhatsApp consent.
9. OTP verify: attempt counter was created without TTL for IDs with no OTP; comparison wasn't constant-time; two parallel requests could both use one code; it did not check the portal was still enabled; it did not unlock the account or revoke old sessions after a password reset; the user insert + link was not in a transaction. → All fixed.
10. `OTP_PEPPER` silently defaulted to a public dev value in production. → API refuses to start in staging/production with a weak pepper.
11. Postgres, Redis and the API were published on all host interfaces with a default password. → Bound to `127.0.0.1`.
12. Backend container ran as root with dev dependencies. → Runs as `node`, dev deps pruned, healthcheck added.
13. nginx: added `nosniff`, `X-Frame-Options`, `Referrer-Policy`, body-size limit, hid version.
14. Audit log could be wiped with `TRUNCATE` (only UPDATE/DELETE were blocked). → Added a TRUNCATE trigger. (Note: the DB owner can still drop triggers; use a separate least-privilege DB role for the app in production.)

### Correctness
15. Coil auto-selection checked H1 (depression) first, so "OCD with comorbid depression" got the **H1** coil. → H7 and H4 checked first (backend and frontend).
16. Portal toggle and session revocation were two separate writes; a failure in between left the portal OFF but sessions alive. → One transaction.
17. Assessment + safety alert were separate writes; a failure could save a critical score **without its alert**. → One transaction.
18. Safety alerts could be "acknowledged" repeatedly. → Only open alerts can be actioned.
19. Scoring errors returned 500; inactive scales could still be administered; broken scoring code could be saved. → 400s, `is_active` check, code is test-run before saving.
20. WhatsApp call had no timeout and a network error crashed the request. → 10 s timeout, logged as `FAILED`.
21. `whatsappConsent` defaulted to **true** if the client omitted it. → Must be sent explicitly. `dob`, phone numbers and lengths validated.
22. Route IDs were not validated (bad UUID → 500). Doctor accounts without a profile caused queries with `undefined`. → Validated / rejected.
23. Logout required an active session, so a revoked patient could not clear their cookie. → Always clears; added `GET /auth/me` (needed by any real frontend).
24. Added DB indexes for the queries the API runs and a unique index preventing duplicate active doctor–patient assignments.

## Frontend fixes (round 1, before it was connected)

1. **Every new patient showed 5 phantom completed sessions** (e.g. "5/30") because completed counts added hard-coded offsets by patient ID. → Stored as `priorCompletedSessions` on the seeded demo patients; new patients start at 0.
2. **Amending a diagnosis snapped the coil back.** Coil was derived from `current diagnosis + original indication`, so after amending MDD → OCD, switching pace reverted to H1. → Coil follows the current diagnosis only; amendment also updates the indication.
3. Registration hard-coded ICD code `F32` for every diagnosis (OCD and smoking were saved as F32), age `34`, next appointment `2026-12-23`, and assumed WhatsApp consent. → Correct ICD code from the selected diagnosis, age from DOB, first appointment = next weekday, explicit consent checkbox (no OTP logged without consent). Patient IDs now use `crypto.getRandomValues` in the backend's format.
4. Recording a session left the old "Scheduled" row in place (duplicate session #19) and did not move the next appointment. → Replaces the scheduled row, rejects duplicates, validates discomfort 0–10, updates next appointment.
5. Approving a postponement changed the next-appointment text but not the scheduled session's date. → Both updated; request links to the actual scheduled session number.
6. Scores were always shown "/ 63" and the chart was capped at 63, even for the 27-point scale. → Uses each assessment's own max.
7. OTP simulator issued codes to patients whose portal was OFF (the backend refuses). → Blocked with a message.
8. Revoked-portal screen always switched to Dr. Sharma, even for Dr. Gurung's patients. → Uses the assigned doctor.
9. Demo patient PT-6H2D-1C9K was on the rapid H1 protocol (38 sessions) but showed 30.

## Still recommended (not done)
- WhatsApp delivery-status webhook (to mark messages DELIVERED / READ / FAILED from Meta's callbacks).
- Replace `cdn.tailwindcss.com` (not for production use) with a built CSS file, self-host Chart.js/Lucide or add SRI hashes, then add a Content-Security-Policy.
- TOTP MFA for staff (the schema has `mfa_enabled` but nothing enforces it; the UI shows "MFA On").
- CSRF: `SameSite=Strict` covers modern browsers; add an Origin check on state-changing routes for defence in depth.
- Run the in-browser scoring test in a Web Worker so an infinite loop can't freeze the doctor's tab.
- Automated tests and CI.

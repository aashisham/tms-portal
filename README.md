# BrainsWay Deep TMS — Full-Stack Clinical Portal Build

Complete decoupled codebase containing:
- **PostgreSQL 16** schema (`database/schema.sql`) with immutable `audit_logs` trigger, versioned diagnoses, multi-doctor assignments, executable rating scales, Deep TMS coil/protocol plans, safety alerts, and WhatsApp template logs.
- **Synthetic seed data** (`database/seed.sql`) for safe local testing (zero real patient records).
- **Node.js / Express / TypeScript API** (`backend/`) with:
  - Salted scrypt password hashing + server-side opaque `HttpOnly` cookie sessions (`auth_sessions`)
  - Instant revocation when a doctor toggles Patient Portal access `OFF`
  - Single-use WhatsApp OTP, stored hashed in Postgres (5-minute TTL, rate limited, max 5 attempts)
  - QuickJS (WebAssembly) sandbox (200 ms CPU, 32 MB memory ceiling) for clinician-defined rating-scale scoring code
  - BrainsWay Deep TMS coil (`H1`, `H7`, `H4`) & `normal` / `rapid` auto-selection engine (`/api/v1/protocols`)
  - Approved PHI-free Meta WhatsApp Business Cloud API adapter (runs in safe mock mode if keys are empty)
- **Portal frontend** (`frontend/`): a static single-page app styled with the `drraviraj.com.np` palette and fonts. Tailwind is compiled at build time and Chart.js, Lucide and the fonts are self-hosted, so the portal loads nothing from third-party CDNs and runs under a strict Content-Security-Policy.
- **"Book now" widget** (`booking-widget/`): one script tag adds online appointment requests to the clinic website.
- **Security tests** (`tests/`): an automated attack suite run in CI (see [SECURITY.md](SECURITY.md)).

> Keep this repository **private**. It contains no patient data, but it describes a clinical system.

## Quickstart (Docker Compose)
```bash
cp .env.example .env
# Edit .env: set POSTGRES_PASSWORD (required) and OTP_PEPPER, e.g. with `openssl rand -hex 24`

# Local demo with synthetic patients:
docker compose -f docker-compose.yml -f docker-compose.demo.yml up --build -d
# Real use (no demo data):
# docker compose up --build -d

# Staff accounts ship without usable passwords; set them before signing in:
docker compose exec -e NEW_PASSWORD='choose-a-12+-char-password' backend node dist/scripts/set-password.js admin@clinic-demo.test
docker compose exec -e NEW_PASSWORD='choose-a-12+-char-password' backend node dist/scripts/set-password.js a.sharma@clinic-demo.test
docker compose exec -e NEW_PASSWORD='choose-a-12+-char-password' backend node dist/scripts/set-password.js s.gurung@clinic-demo.test
```
- **Web portal:** `http://localhost:8080`: sign in with a clinic email + password (doctor / admin) or a Patient ID + password (patient).
- **API health:** `http://localhost:8080/api/v1/health`
- **PostgreSQL:** `127.0.0.1:5432` (bound to this machine only)

Frontend development without Docker: `cd frontend && npm ci && npm run build`, then serve `frontend/public/` and proxy `/api/v1` to the backend (`cd backend && npm ci && npm run dev`).

### Demo data & testing the patient portal
`database/demo_data.sql` loads four synthetic patients (three for Dr. Sharma, one for Dr. Gurung; one with portal access OFF). It is only loaded when you add `-f docker-compose.demo.yml`. **Never use the demo file on a server with real data.**

To try the patient portal: on the sign-in page choose *Patient: activate portal*, enter a Patient ID (e.g. `PT-8A4C-9E2D`), then read the 6-digit code from `docker compose logs backend` (in development, with no WhatsApp keys, codes are printed there as `[whatsapp:mock]`). Choose a password and you are signed in.

### WhatsApp appointment reminders
The API sends each booked session one `appointment_reminder` message `REMINDER_LEAD_HOURS` (default 24) before it, checking every `REMINDER_INTERVAL_MINUTES` (default 15; `0` turns it off). Booking a session sends `appointment_confirmed`. Messages contain only the date and time, in `CLINIC_TIMEZONE` (default `Asia/Kathmandu`), and go only to patients who gave WhatsApp consent. Admins can also press *Send due appointment reminders now* on the WhatsApp Registry tab.
Before going live, get these templates approved in Meta Business Manager, each with **one body variable** (the date/time): `appointment_confirmed`, `appointment_reminder`, plus `portal_verification_code` (the code) and `postponement_update` (no variables).

### Online booking from your website ("Book now")
The `booking-widget/` folder is a standalone script for the clinic's existing website. Add one tag before `</body>`:

```html
<script src="https://YOUR-PORTAL-HOST/booking-widget.js" defer></script>
```

and put `data-tms-book` on any Book now button. Patients pick a service and a free slot and leave their details; doctors confirm or decline the request under **Website Bookings**. Admins set the hours, breaks, slot length, holidays and services under **Booking Slots**. Set `BOOKING_ALLOWED_ORIGINS` to your website's address in `.env`. Full guide: [booking-widget/README.md](booking-widget/README.md).

### Screening tools
1. **Admin, Screening Tools:** start from PHQ-9, GAD-7 or a blank tool, edit the JSON definition, press *Check and preview* to test the scoring, then save. A new tool is off until the admin presses *Make available*.
2. **Doctor, patient chart, Screening:** send a tool to the patient. Only then does it appear in that patient's portal.
3. **Patient:** answers in the portal and sees that the answers were sent, but no result.
4. **Doctor, Screening Results:** reads the score, interpretation and answers, then keeps the result private or shares a message with the patient, with or without the score. This can be changed later.

A definition is data and is never executed. It sets the questions, answer scores, interpretation bands (separate wording for doctor and patient), subscales and safety alert rules. The server refuses bands that leave a score uninterpreted and alert rules that could never fire. The editor explains every field. Editing a tool saves a new version; questionnaires already sent keep theirs.

Before using a tool with patients, confirm its licence and have a clinician approve the interpretation and patient wording, including the wording supplied with PHQ-9 and GAD-7. The supplied versions are in English and meant for adults.

### Updating an existing database
The database init scripts only run on an empty volume. `schema.sql` is safe to run again, so after pulling changes back up the database and run:

```bash
docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < database/schema.sql
docker compose up --build -d
```

### Installing the database on Supabase
This creates the tables in a private `tms` schema and a limited `tms_api` role for the API. It loads no demo accounts and is safe to run again after pulling changes.

1. In Supabase, download the certificate under **Database Settings, SSL Configuration** and turn on **Enforce SSL**.
2. In `backend/`, run `npm ci && npm run build`, set the three variables described at the top of `src/scripts/install-db.ts`, then run `npm run install-db`.
3. Set `DATABASE_URL` to the `tms_api` login (through Supabase's pooler the user name is `tms_api.<project-ref>`) and keep `DATABASE_CA_CERT` set.
4. Create the first admin: set `NEW_PASSWORD`, then run `npm run create-admin -- you@example.com`. Add doctors in the portal.

### Hosting for free: Cloudflare Pages + Supabase
The pages run on Cloudflare Pages and the API as a Supabase Edge Function. Steps: [docs/FREE_SETUP.md](docs/FREE_SETUP.md).

## Going live
Follow the deployment checklist in [SECURITY.md](SECURITY.md#deployment-checklist). In short:
1. `NODE_ENV=production`, the portal behind HTTPS, and `CORS_ORIGIN` / `BOOKING_ALLOWED_ORIGINS` set to `https://` addresses. The API refuses to start with weak or development settings in production.
2. Strong `POSTGRES_PASSWORD` and `OTP_PEPPER`, kept out of Git (`.env` is ignored).
3. No `docker-compose.demo.yml`.
4. WhatsApp Business credentials and approved templates.
5. Before storing real patient information: TOTP MFA for staff, encrypted backups, an independent penetration test, clinical safety sign-off and rating-scale licence checks (e.g. BDI-II).

## Project history
[docs/REVIEW.md](docs/REVIEW.md) lists every fix and feature added during the review, with what was tested.

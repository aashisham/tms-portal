# Put the test portal online for free: Cloudflare Pages + Supabase

Separate from the portfolio site. Use made-up patients only until the "Before real patients" list is done.

| Part | Runs on |
|---|---|
| Pages, plus a small forwarder for `/api/*` | Cloudflare Pages (free) |
| API | Supabase Edge Function named `api` (free) |
| Data and the reminder schedule | Supabase Postgres (free) |

## 1. Database

1. Create a Supabase project just for the portal: Data API **off**, automatic RLS **on**.
2. Database Settings, SSL Configuration: turn on **Enforce SSL** and download the certificate.
3. Create `backend/.env` (ignored by Git) with `ADMIN_DATABASE_URL` (Session pooler string of the `postgres` user),
   `API_DB_PASSWORD` (24+ random letters and digits), `DATABASE_URL` (same string, but user
   `tms_api.PROJECT-REF` and that password) and `DATABASE_CA_CERT` (the certificate text, in quotes).
4. In `backend`: `npm ci`, `npm run build`, `npm run install-db`, then create the admin with
   `NEW_PASSWORD` set: `node dist/scripts/create-admin.js you@example.com`.

## 2. Website address

In `frontend`:

```powershell
npx wrangler login
npx wrangler pages project create tms-portal --production-branch main
```

Note the address it gives you, such as `https://tms-portal.pages.dev`.

## 3. API

Create `supabase/.env.functions` (ignored by Git). Make each secret with `openssl rand -hex 32`:

```
DATABASE_URL=<as in backend/.env, but port 6543 instead of 5432>
DATABASE_CA_CERT=<the certificate on one line, with \n between the lines>
DATABASE_POOL_SIZE=3
NODE_ENV=staging
CORS_ORIGIN=https://tms-portal.pages.dev
BOOKING_ALLOWED_ORIGINS=https://tms-portal.pages.dev
OTP_PEPPER=<secret 1>
PROXY_SECRET=<secret 2>
CRON_SECRET=<secret 3>
```

From the project folder:

```powershell
npm --prefix backend run build:edge
npx supabase login
npx supabase secrets set --env-file supabase/.env.functions --project-ref PROJECT-REF
npx supabase functions deploy api --use-api --project-ref PROJECT-REF
```

## 4. Website

In `frontend`. `PROXY_SECRET` is secret 2 from above, `API_REGION` is the database's region (e.g. `eu-west-1`),
and `API_URL` is `https://PROJECT-REF.supabase.co/functions/v1`:

```powershell
npx wrangler pages secret put API_URL --project-name tms-portal
npx wrangler pages secret put API_REGION --project-name tms-portal
npx wrangler pages secret put PROXY_SECRET --project-name tms-portal
npm run build:cloudflare
npx wrangler pages deploy dist --project-name tms-portal --branch main
```

## 5. Reminders

Add `API_URL` and `CRON_SECRET` to `backend/.env`, then in `backend` run `npm run schedule-jobs`.
Afterwards remove `ADMIN_DATABASE_URL` from `backend/.env`; it is only needed for database changes.

## Testing the patient side

WhatsApp is not connected yet, so messages, including sign-in codes, go to the function's private log:
Supabase, Edge Functions, `api`, Logs. This happens only while `NODE_ENV` is `staging`.

1. As a doctor, register a made-up patient with **WhatsApp consent ticked**, and note the Patient ID (`PT-XXXX-XXXX`).
2. Sign out, choose *Patient: activate portal*, enter the ID and ask for a code.
3. In the log, search for `whatsapp:mock`. The code is the number in `params=["123456"]`. It lasts 5 minutes.

If the log says `no code sent for ...`, the ID is wrong, consent was not ticked, or portal access is off.
At most 3 codes per patient every 15 minutes, and 10 a day.

## Before real patients

- Set `NODE_ENV` to `production`, and connect WhatsApp.
- Move to Supabase Pro: the free plan has no automatic backups and pauses after a week without activity.
- Complete the checklist in [SECURITY.md](../SECURITY.md).

## Test it locally

`bash tests/run-hosting-tests.sh` runs every test in Cloudflare's and Supabase's local runtimes, with the
hosted limits (256 MB, 2 s of processing). It needs Docker and no accounts.

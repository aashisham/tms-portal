# Patient portal: build plan

Goal: finish the full portal in this project on Cloudflare Pages and Supabase, then add it to the
portfolio site (`ravi-portfolio`) without rewriting it. The portfolio project is not changed until phase 4.

## Target setup

```
portfolio site (Cloudflare Pages)          portal (Cloudflare Pages, free)
  "Book now" popup, "Patient login" link ->  static pages
                                             /api/* forwarder --> Supabase Edge Function "api" (Express)
                                                                    |
                                                                    +-> Supabase Postgres, private schema "tms"
```

This is the same shape as the portfolio: Pages in front, Supabase behind, no paid Cloudflare plan.

## Decisions that keep the later move simple

| Topic | Decision | Why |
|---|---|---|
| Address | Own subdomain, e.g. `portal.<domain>`, linked from the portfolio | A script flaw on the public site cannot use a patient's or doctor's portal session |
| Paths | Portal files use relative URLs; the API address is configurable | It can also be served from another address if needed |
| Logins | The portal keeps its own logins, not Supabase Auth | In the portfolio project every signed-in Supabase user is a site admin |
| Database | All tables in a private `tms` schema, reached only by the API's own role | Not published by Supabase's Data API; no clash with the site's tables |
| Supabase project | Separate project recommended for patient records | Separate keys, backups and staff access. Only `DATABASE_URL` differs, so this can be decided at deployment |
| Booking | The existing `booking-widget.js` | One script tag on the portfolio site |

## Phases

### 1. Groundwork (works on any host)
- [x] Install script for Supabase: private schema, limited API role, row-level security, encrypted connection
- [x] Production starting data without demo accounts, and a command to create the first admin
- [x] Login codes stored in Postgres instead of Redis

### 2. Free hosting
- [x] API runs as a Supabase Edge Function within the free limits (256 MB, 2 s of processing)
- [x] Cloudflare Pages forwards `/api/*`; the API refuses callers that skip the site
- [x] Password hashing with scrypt, shared rate limits in Postgres
- [x] Reminders from Supabase's scheduler
- [ ] Test copy online ([steps](FREE_SETUP.md))

### 3. Before real patients
- [ ] Two-factor login for staff
- [ ] Tested backups
- [ ] WhatsApp templates approved
- [ ] Penetration test, clinical sign-off and rating-scale licence checks

### 4. Add to the portfolio site
- [ ] Booking popup on `/deeptms` in place of the current consultation form
- [ ] "Patient login" link to the portal
- [ ] Portfolio address added to `BOOKING_ALLOWED_ORIGINS`

## Expected running cost
Testing: free. Real patients: Supabase Pro (from $25/month) for daily backups and no pausing. WhatsApp messages are extra.

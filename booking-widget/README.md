# "Book now" widget

A single JavaScript file that adds online appointment requests to any existing website. It has no dependencies, works with any site builder that lets you paste HTML, and keeps its styles inside a Shadow DOM so it can't clash with your site's CSS.

## What the patient sees

1. They click any **Book now** button on your site.
2. A booking window opens over the page: choose a service, then a day and a free time slot (shown in clinic time).
3. They enter name, date of birth, mobile/WhatsApp, optional email and a note, and tick the consent box.
4. They get a reference such as `BK-7QK2MD`. If they ticked WhatsApp updates, the `booking_received` template is sent.

The request appears in the portal under **Website Bookings** for doctors. A doctor either:

- **Confirms** it: picks the diagnosis and treatment pace, can adjust the time, and the system registers the patient, creates the treatment plan, books session #1 and sends the usual WhatsApp appointment confirmation. If a patient with the same date of birth and phone already exists, the card warns about a possible duplicate.
- **Declines** it with an internal note: the patient gets the `booking_update` WhatsApp template (the note is never sent).

The requested slot is held while the request is pending, so two people can't request the same last place.

## Install on your website

1. Add this once, just before `</body>` (change the host to wherever the portal runs):

   ```html
   <script src="https://portal.drraviraj.com.np/booking-widget.js" data-phone="+977-1-XXXXXXX" defer></script>
   ```

2. Turn any button or link into a booking button with `data-tms-book`:

   ```html
   <button data-tms-book>Book now</button>
   <a href="#" data-tms-book data-service="tms_ocd">Book an OCD assessment</a>
   ```

   Service ids: `tms_depression`, `tms_ocd`, `tms_smoking`, `consultation`. Without `data-service` the patient chooses.

3. On the server, list your website's address(es) in `.env` and restart the backend:

   ```
   BOOKING_ALLOWED_ORIGINS=https://drraviraj.com.np,https://www.drraviraj.com.np
   ```

   Browsers on any other site are refused by CORS.

### Script tag options

| Attribute | Default | Purpose |
|---|---|---|
| `data-api` | the script's own host + `/api/v1` | Where the booking API lives, if different |
| `data-portal` | the script's own host | "Already a patient? Sign in" link |
| `data-phone` | none | Clinic number shown if online booking fails |

| `data-clinic` | "Book online" | Small caption above the window title, e.g. `Deep TMS · Index Speciality Clinic` |

### Matching your site's look

Colours, fonts and corner radius default to drraviraj.com.np. On another site, override any of these in your own CSS:

```css
:root {
  --tmsb-accent: #bd4488; --tmsb-accent-hover: #a63a76; --tmsb-accent-soft: #F5E2E8;
  --tmsb-heading: #4A3B32; --tmsb-text: #6B5A4E; --tmsb-muted: #A39183;
  --tmsb-bg: #fff; --tmsb-surface: #FCF9F2; --tmsb-border: #e5e7eb;
  --tmsb-font: Inter, sans-serif; --tmsb-font-heading: Comfortaa, sans-serif;
  --tmsb-radius: 8px; --tmsb-radius-lg: 12px;
}
```

The widget uses the fonts your page already loads.

### JavaScript API

```js
TMSBooking.open({ service: 'tms_depression', notes: 'optional text to prefill' });
TMSBooking.close();
document.addEventListener('tms-booking:submitted', (e) => console.log(e.detail.reference)); // e.g. for analytics
```

## Clinic hours and slots

Admins change these in the portal under **Booking Slots**: weekly hours with breaks, slot length, patients per slot, notice, how far ahead, closed dates, services offered, and a pause switch. The `.env` values below are only used until an admin first saves.

### Starting values (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `BOOKING_DAYS` | `0,1,2,3,4,5` | Weekdays open for booking (0 = Sunday). Default Sunday to Friday. |
| `BOOKING_OPEN` / `BOOKING_CLOSE` | `09:00` / `18:00` | First slot start and closing time, clinic time (matches Index Speciality Clinic, Sun–Fri 9 AM–6 PM) |
| `BOOKING_SLOT_MINUTES` | `30` | Slot length |
| `BOOKING_SLOT_CAPACITY` | `1` | How many patients per slot (scheduled sessions + pending requests) |
| `BOOKING_MIN_NOTICE_HOURS` | `12` | Earliest bookable slot from now |
| `BOOKING_HORIZON_DAYS` | `30` | How far ahead patients can book |
| `CLINIC_TIMEZONE` | `Asia/Kathmandu` | Time zone for all of the above |

## WhatsApp templates to get approved in Meta Business Manager

| Name | Variables | Suggested body |
|---|---|---|
| `booking_received` | 1: reference, 2: date and time | We have received your appointment request {{1}} for {{2}}. Our team will contact you to confirm. |
| `booking_update` | 1: reference | Your appointment request {{1}} could not be confirmed for the requested time. The clinic will contact you to arrange another time. |

Until they are approved, messages are logged as FAILED in the WhatsApp log and the booking still goes through.

## Protection against abuse

- No patient data is ever exposed by the public endpoints; availability shows only free/busy per slot.
- 5 booking submissions per hour per IP address, 60 availability lookups per minute.
- A hidden honeypot field silently drops most form-filling bots.
- Requests are only accepted for real slots inside the booking window, and the slot check is done under a lock.
- Origins outside `BOOKING_ALLOWED_ORIGINS` are refused by the browser (CORS), and the portal's own cookies are never sent to these endpoints.

## Hosting the file

`docker-compose.yml` already serves `booking-widget/booking-widget.js` at `/booking-widget.js` on the portal's web server, with a 10-minute cache. You can also copy the file to your website's own hosting and set `data-api` to the portal's API address.

## Try it locally

With the stack running (`docker compose up`), serve this folder on another port and open the demo:

```
cd booking-widget && python3 -m http.server 8091
# add http://localhost:8091 to BOOKING_ALLOWED_ORIGINS, restart backend, then open http://localhost:8091/demo.html
```

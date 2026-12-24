/*!
 * TMS clinic "Book now" widget. Standalone, no dependencies.
 *
 * Usage on any page:
 *   <script src="https://portal.example.com/booking-widget.js" defer></script>
 *   <button data-tms-book>Book now</button>
 *   <a href="#" data-tms-book data-service="tms_ocd">Book OCD assessment</a>
 *
 * Optional attributes on the <script> tag:
 *   data-api="https://portal.example.com/api/v1"   API base (default: this script's origin + /api/v1)
 *   data-portal="https://portal.example.com/"       "Already a patient?" link (default: this script's origin)
 *   data-phone="+977-1-5555555"                     Clinic phone shown when online booking fails
 *
 * JavaScript API:  window.TMSBooking.open({ service: 'tms_depression' })  /  window.TMSBooking.close()
 */
(function () {
  'use strict';
  if (window.TMSBooking) return;

  var script = document.currentScript || (function () {
    var all = document.querySelectorAll('script[src*="booking-widget"]');
    return all[all.length - 1];
  })();
  var scriptOrigin = (function () {
    try { return new URL(script.src, location.href).origin; } catch (e) { return location.origin; }
  })();
  var API = ((script && script.getAttribute('data-api')) || scriptOrigin + '/api/v1').replace(/\/+$/, '');
  var PORTAL = (script && script.getAttribute('data-portal')) || scriptOrigin + '/';
  var PHONE = (script && script.getAttribute('data-phone')) || '';
  var CLINIC_NAME = (script && script.getAttribute('data-clinic')) || '';

  // ---------- tiny helpers ----------
  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'text') el.textContent = v;
      else if (k === 'on') Object.keys(v).forEach(function (ev) { el.addEventListener(ev, v[ev]); });
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    (children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return el;
  }

  function request(method, path, body) {
    var opts = { method: method, headers: { Accept: 'application/json' }, credentials: 'omit', mode: 'cors' };
    if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(API + path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var msg = data && data.error;
          if (!msg && data && data.issues && data.issues[0]) msg = data.issues[0].message;
          if (res.status === 429) msg = msg || 'Too many attempts. Please wait a little and try again.';
          var err = new Error(msg || 'Something went wrong. Please try again.');
          err.status = res.status;
          throw err;
        }
        return data;
      });
    }, function () {
      var err = new Error('We could not reach the clinic booking system. Please check your connection and try again.');
      err.status = 0;
      throw err;
    });
  }

  function fmtDay(dateStr, tz) {
    // dateStr is a clinic-local calendar date; format it at noon UTC so it never shifts a day.
    var d = new Date(dateStr + 'T12:00:00Z');
    return {
      dow: d.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }),
      day: d.toLocaleDateString('en-GB', { day: 'numeric', timeZone: 'UTC' }),
      mon: d.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }),
      long: d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }),
    };
  }
  function addDays(dateStr, n) {
    var p = dateStr.split('-').map(Number);
    return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10);
  }
  function todayIn(tz) {
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
    catch (e) { return new Date().toISOString().slice(0, 10); }
  }

  // ---------- styles (inside shadow DOM so the host page is unaffected) ----------
  // Every colour, font and radius is a CSS custom property, so a host site can restyle the widget
  // from its own stylesheet, e.g.  :root { --tmsb-accent: #0a7; --tmsb-radius: 4px; }
  // Custom properties pass into the Shadow DOM; nothing else from the page does.
  // Defaults match drraviraj.com.np (Tailwind theme: accent, brand, text-heading, text-body, cream).
  var CSS = [
    ':host{all:initial;',
    '  --tmsb-accent:#bd4488;--tmsb-accent-hover:#a63a76;--tmsb-accent-soft:#F5E2E8;',
    '  --tmsb-brand:#786ea3;--tmsb-brand-soft:#f3f1f8;',
    '  --tmsb-heading:#4A3B32;--tmsb-text:#6B5A4E;--tmsb-muted:#A39183;',
    '  --tmsb-bg:#ffffff;--tmsb-surface:#FCF9F2;--tmsb-border:#e5e7eb;',
    '  --tmsb-head-bg:linear-gradient(135deg,#FCF5FC 0%,#F8EEF8 40%,#FCF5FC 70%,#F8EEF8 100%);',
    '  --tmsb-font:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;',
    '  --tmsb-font-heading:Comfortaa,Inter,ui-sans-serif,system-ui,sans-serif;',
    '  --tmsb-radius:8px;--tmsb-radius-lg:12px;--tmsb-shadow:0 8px 30px rgba(0,0,0,.10);--tmsb-overlay:rgba(74,59,50,.45)}',
    '*{box-sizing:border-box}',
    '.backdrop{position:fixed;inset:0;z-index:2147483000;background:var(--tmsb-overlay);display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--tmsb-font);color:var(--tmsb-text);-webkit-font-smoothing:antialiased}',
    '.backdrop.intro{animation:fade .15s ease-out}',
    '.backdrop.intro .dialog{animation:rise .2s ease-out}',
    '@keyframes fade{from{opacity:0}to{opacity:1}}',
    '@keyframes rise{from{transform:translateY(8px)}to{transform:none}}',
    '@media (prefers-reduced-motion:reduce){.backdrop.intro,.backdrop.intro .dialog{animation:none}}',
    '.dialog{background:var(--tmsb-bg);border-radius:var(--tmsb-radius-lg);width:100%;max-width:580px;max-height:calc(100vh - 32px);display:flex;flex-direction:column;box-shadow:var(--tmsb-shadow);overflow:hidden}',
    '.head{padding:20px 24px 14px;display:flex;align-items:flex-start;gap:12px;background:var(--tmsb-head-bg)}',
    '.eyebrow{margin:0 0 4px;font:600 11px/1.2 var(--tmsb-font);letter-spacing:.12em;text-transform:uppercase;color:var(--tmsb-accent)}',
    '.head h2{font-family:var(--tmsb-font-heading);font-size:20px;line-height:1.3;margin:0;color:var(--tmsb-heading);font-weight:700;letter-spacing:-.01em}',
    '.head p.sub{margin:4px 0 0;font-size:13px;color:var(--tmsb-text)}',
    '.x{border:0;background:transparent;font-size:24px;line-height:1;cursor:pointer;color:var(--tmsb-text);padding:4px 8px;border-radius:var(--tmsb-radius)}',
    '.x:hover{color:var(--tmsb-accent);background:rgba(255,255,255,.7)}',
    '.steps{display:flex;gap:6px;padding:0 24px 0;background:var(--tmsb-head-bg)}',
    '.steps span{flex:1;height:4px;border-radius:4px;background:rgba(120,110,163,.18);margin-bottom:12px}',
    '.steps span.on{background:var(--tmsb-accent)}',
    '.body{padding:18px 24px;overflow:auto;flex:1}',
    '.foot{padding:14px 24px;border-top:1px solid var(--tmsb-border);display:flex;gap:10px;justify-content:space-between;align-items:center;background:var(--tmsb-surface)}',
    'button.primary{display:inline-flex;align-items:center;justify-content:center;background:var(--tmsb-accent);color:#fff;border:2px solid transparent;border-radius:var(--tmsb-radius);padding:11px 22px;font:500 14px var(--tmsb-font);cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.05);transition:background .2s}',
    'button.primary:hover{background:var(--tmsb-accent-hover)}',
    'button.primary[disabled]{opacity:.5;cursor:not-allowed}',
    'button.ghost{background:transparent;color:var(--tmsb-accent);border:2px solid var(--tmsb-accent);border-radius:var(--tmsb-radius);padding:9px 18px;font:500 14px var(--tmsb-font);cursor:pointer;transition:background .2s}',
    'button.ghost:hover{background:var(--tmsb-accent-soft)}',
    'button:focus-visible,input:focus-visible,textarea:focus-visible,a:focus-visible{outline:2px solid var(--tmsb-accent);outline-offset:2px}',
    '.svc{display:block;width:100%;text-align:left;background:var(--tmsb-bg);border:1.5px solid var(--tmsb-border);border-radius:var(--tmsb-radius-lg);padding:14px 16px;margin:0 0 10px;cursor:pointer;font:inherit;color:inherit;transition:border-color .2s,box-shadow .2s}',
    '.svc:hover{border-color:var(--tmsb-accent);box-shadow:0 2px 16px rgba(0,0,0,.06)}',
    '.svc[aria-pressed="true"]{border-color:var(--tmsb-accent);background:var(--tmsb-accent-soft)}',
    '.svc b{display:block;font:700 15px var(--tmsb-font-heading);color:var(--tmsb-heading);margin-bottom:4px}',
    '.svc small{font-size:13px;color:var(--tmsb-text);line-height:1.45}',
    '.days{display:flex;gap:8px;overflow-x:auto;padding-bottom:8px;margin-bottom:8px}',
    '.day{flex:0 0 64px;border:1.5px solid var(--tmsb-border);background:var(--tmsb-bg);border-radius:var(--tmsb-radius);padding:8px 4px;text-align:center;cursor:pointer;font:inherit;color:var(--tmsb-heading)}',
    '.day small{display:block;font-size:11px;color:var(--tmsb-muted)}',
    '.day b{display:block;font:700 18px var(--tmsb-font-heading)}',
    '.day:hover{border-color:var(--tmsb-accent)}',
    '.day[aria-pressed="true"]{border-color:var(--tmsb-accent);background:var(--tmsb-accent-soft)}',
    '.day[disabled]{opacity:.4;cursor:not-allowed}',
    '.slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:8px}',
    '.slot{border:1.5px solid var(--tmsb-border);background:var(--tmsb-bg);border-radius:var(--tmsb-radius);padding:9px 0;cursor:pointer;font:500 14px var(--tmsb-font);color:var(--tmsb-heading);font-variant-numeric:tabular-nums}',
    '.slot:hover{border-color:var(--tmsb-accent);color:var(--tmsb-accent)}',
    '.slot[aria-pressed="true"]{border-color:var(--tmsb-accent);background:var(--tmsb-accent);color:#fff}',
    '.weeknav{display:flex;gap:8px;text-align:center;justify-content:space-between;align-items:center;margin-bottom:10px;font-size:12px;color:var(--tmsb-muted)}',
    '.weeknav button{white-space:nowrap;background:none;border:0;color:var(--tmsb-accent);font:600 13px var(--tmsb-font);cursor:pointer;padding:4px 6px;border-radius:var(--tmsb-radius)}',
    '.weeknav button[disabled]{opacity:.35;cursor:not-allowed}',
    'label{display:block;font-size:12px;font-weight:500;margin:12px 0 4px;color:var(--tmsb-text)}',
    'label .opt{font-weight:400;color:var(--tmsb-muted)}',
    'input[type=text],input[type=tel],input[type=email],input[type=date],textarea{width:100%;border:1px solid var(--tmsb-border);border-radius:var(--tmsb-radius);padding:10px 14px;font:14px var(--tmsb-font);background:var(--tmsb-bg);color:var(--tmsb-heading);box-shadow:0 1px 2px rgba(0,0,0,.05)}',
    'input:focus,textarea:focus{border-color:var(--tmsb-accent);outline:none;box-shadow:0 0 0 1px var(--tmsb-accent)}',
    'textarea{min-height:76px;resize:vertical}',
    '.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}',
    '@media (max-width:480px){.row{grid-template-columns:1fr}.head,.body,.foot{padding-left:16px;padding-right:16px}.steps{padding-left:16px;padding-right:16px}}',
    '.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:12px;line-height:1.5;margin:12px 0 0;color:var(--tmsb-text);cursor:pointer}',
    '.check input{margin-top:1px;accent-color:var(--tmsb-accent);width:16px;height:16px;flex:0 0 auto}',
    '.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}',
    '.err{background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;border-radius:var(--tmsb-radius);padding:10px 14px;font-size:13px;margin-bottom:12px}',
    '.note{font-size:12px;color:var(--tmsb-muted);margin-top:10px;line-height:1.5}',
    '.note a,.done a{color:var(--tmsb-accent)}',
    '.summary{background:var(--tmsb-surface);border-radius:var(--tmsb-radius);padding:10px 14px;font-size:13px;margin-bottom:8px;color:var(--tmsb-text)}',
    '.summary b{color:var(--tmsb-accent);font-weight:600}',
    '.empty{padding:24px;text-align:center;color:var(--tmsb-text);font-size:14px}',
    '.spin{display:inline-block;width:20px;height:20px;border:3px solid var(--tmsb-accent-soft);border-top-color:var(--tmsb-accent);border-radius:50%;animation:sp .8s linear infinite;vertical-align:middle}',
    '@keyframes sp{to{transform:rotate(360deg)}}',
    '.done{text-align:center;padding:12px 4px;color:var(--tmsb-text);font-size:14px}',
    '.done .tick{width:56px;height:56px;border-radius:50%;background:#E8EFE8;color:#5A8A5E;font-size:28px;line-height:56px;margin:0 auto 12px}',
    '.done h3{font:700 19px var(--tmsb-font-heading);color:var(--tmsb-heading);margin:0 0 8px}',
    '.done .ref{display:inline-block;font:700 20px var(--tmsb-font-heading);color:var(--tmsb-accent);letter-spacing:1px;margin:12px 0 4px;padding:8px 18px;border-radius:var(--tmsb-radius);background:var(--tmsb-accent-soft)}',
    '.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}',
  ].join('\n');

  var sheet = null;
  try { sheet = new CSSStyleSheet(); sheet.replaceSync(CSS); } catch (e) { sheet = null; }

  // ---------- state ----------
  var host = null, root = null, lastFocus = null;
  var S = null;

  function freshState(service) {
    return {
      step: service ? 1 : 0, // 0 service, 1 time, 2 details, 3 done
      config: null, service: service || null,
      from: null, days: null, loadingSlots: false, day: null, slot: null,
      form: { fullName: '', dob: '', phone: '', waSame: true, whatsapp: '', email: '', notes: '', contactConsent: false, whatsappConsent: false, website: '' },
      error: '', busy: false, result: null,
    };
  }

  function open(opts) {
    opts = opts || {};
    if (host) close();
    lastFocus = document.activeElement;
    S = freshState(opts.service);
    if (opts.notes) S.form.notes = String(opts.notes).slice(0, 1000);
    host = h('div', { 'data-tms-booking-root': '' });
    root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    document.body.appendChild(host);
    document.addEventListener('keydown', onKey, true);
    S.prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    render();
    request('GET', '/public/booking/config').then(function (cfg) {
      S.config = cfg;
      if (S.service && !cfg.services.some(function (s) { return s.id === S.service; })) { S.service = null; S.step = 0; }
      S.from = todayIn(cfg.timezone);
      render();
      if (S.step === 1 && cfg.onlineBookingEnabled !== false) loadSlots();
    }, function (e) { S.error = e.message; render(); });
  }

  function close() {
    if (!host) return;
    document.removeEventListener('keydown', onKey, true);
    document.documentElement.style.overflow = S ? S.prevOverflow || '' : '';
    host.remove();
    host = root = null; S = null;
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch (e) { /* ignore */ }
  }

  function onKey(e) {
    if (!host) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key === 'Tab') {
      var f = root.querySelectorAll('button:not([disabled]),input:not([tabindex="-1"]),textarea,a[href],[tabindex="0"]');
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1], active = root.activeElement;
      if (e.shiftKey && (active === first || !active)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (active === last || !active)) { e.preventDefault(); first.focus(); }
    }
  }

  function loadSlots() {
    S.loadingSlots = true; S.days = null; S.error = ''; render();
    request('GET', '/public/booking/availability?from=' + S.from + '&days=7').then(function (data) {
      if (!S) return;
      S.loadingSlots = false; S.days = data.days;
      var keep = S.day && data.days.some(function (d) { return d.date === S.day; });
      if (!keep) {
        var firstOpen = data.days.filter(function (d) { return d.slots.some(function (s) { return s.available; }); })[0];
        S.day = firstOpen ? firstOpen.date : null;
      }
      render();
    }, function (e) { if (!S) return; S.loadingSlots = false; S.error = e.message; render(); });
  }

  function svc() {
    return S.config && S.config.services.filter(function (s) { return s.id === S.service; })[0];
  }

  // ---------- rendering ----------
  function render() {
    if (!root) return;
    var focusId = root.activeElement && root.activeElement.id;
    root.innerHTML = '';
    // A constructed stylesheet isn't subject to the host page's CSP style-src, so the widget
    // works on sites with a strict Content-Security-Policy. Older browsers get a <style> tag.
    if (sheet && root.adoptedStyleSheets !== undefined && root !== host) root.adoptedStyleSheets = [sheet];
    else root.appendChild(h('style', { text: CSS }));
    var titles = ['Choose a service', 'Pick a date and time', 'Your details', 'Request received'];
    var dialog = h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tmsb-title' }, [
      h('div', { class: 'head' }, [
        h('div', { style: 'flex:1' }, [
          h('p', { class: 'eyebrow', text: CLINIC_NAME || 'Book online' }),
          h('h2', { id: 'tmsb-title', text: titles[S.step] }),
          h('p', { class: 'sub', text: S.step < 3 ? 'Step ' + (S.step + 1) + ' of 3' : 'Thank you' }),
        ]),
        h('button', { class: 'x', type: 'button', 'aria-label': 'Close booking window', on: { click: close } }, ['\u00d7']),
      ]),
      S.step < 3 ? h('div', { class: 'steps', 'aria-hidden': 'true' }, [0, 1, 2].map(function (i) { return h('span', { class: i <= S.step ? 'on' : '' }); })) : null,
      h('div', { class: 'body' }, [
        S.error ? h('div', { class: 'err', role: 'alert', text: S.error + (PHONE && S.error ? ' You can also call us on ' + PHONE + '.' : '') }) : null,
      ].concat(bodyFor())),
      footFor(),
    ]);
    root.appendChild(h('div', { class: S.shown ? 'backdrop' : 'backdrop intro', on: { mousedown: function (e) { if (e.target === e.currentTarget) close(); } } }, [dialog]));
    S.shown = true;
    var again = focusId && root.getElementById ? root.getElementById(focusId) : null;
    (again || root.querySelector('[data-autofocus]') || root.querySelector('.x')).focus();
  }

  function bodyFor() {
    if (!S.config) {
      return S.error ? [] : [h('div', { class: 'empty' }, [h('span', { class: 'spin', 'aria-hidden': 'true' }), h('span', { class: 'sr', text: 'Loading' })])];
    }
    if (S.config.onlineBookingEnabled === false) {
      return [h('div', { class: 'empty', role: 'status' }, [
        h('p', { style: 'margin:0 0 6px;font-weight:600;color:var(--tmsb-heading)', text: 'Online booking is paused at the moment.' }),
        h('p', { style: 'margin:0', text: PHONE ? 'Please call us on ' + PHONE + ' to book your appointment.' : 'Please call the clinic to book your appointment.' }),
        PHONE ? h('p', { style: 'margin:14px 0 0' }, [h('a', { href: 'tel:' + PHONE.replace(/[^+\d]/g, ''), style: 'color:var(--tmsb-accent);font-weight:600', text: 'Call ' + PHONE })]) : null,
      ])];
    }
    if (S.step === 0) {
      return S.config.services.map(function (s, i) {
        return h('button', {
          class: 'svc', type: 'button', 'aria-pressed': String(S.service === s.id), 'data-autofocus': i === 0 ? '' : null,
          id: 'tmsb-svc-' + s.id,
          on: { click: function () { S.service = s.id; S.step = 1; S.error = ''; loadSlots(); } },
        }, [h('b', { text: s.label }), h('small', { text: s.description })]);
      }).concat([
        h('p', { class: 'note' }, ['Already a patient with us? ', h('a', { href: PORTAL, target: '_blank', rel: 'noopener', text: 'Sign in to the patient portal' }), ' to see or move your sessions.']),
      ]);
    }
    if (S.step === 1) {
      var tz = S.config.timezone;
      var today = todayIn(tz);
      var maxFrom = addDays(today, Math.max(0, S.config.horizonDays - 7));
      var out = [h('div', { class: 'summary' }, ['Service: ', h('b', { text: svc() ? svc().label : '' })])];
      out.push(h('div', { class: 'weeknav' }, [
        h('button', { type: 'button', id: 'tmsb-prev', disabled: S.from <= today || S.loadingSlots, on: { click: function () { S.from = addDays(S.from, -7) < today ? today : addDays(S.from, -7); S.slot = null; loadSlots(); } } }, ['\u2039 Earlier']),
        h('span', { text: 'Times shown in clinic time (' + tz + ')' }),
        h('button', { type: 'button', id: 'tmsb-next', disabled: S.from >= maxFrom || S.loadingSlots, on: { click: function () { S.from = addDays(S.from, 7); S.slot = null; loadSlots(); } } }, ['Later \u203a']),
      ]));
      if (S.loadingSlots || !S.days) {
        out.push(h('div', { class: 'empty' }, [h('span', { class: 'spin', 'aria-hidden': 'true' }), h('span', { class: 'sr', text: 'Loading available times' })]));
        return out;
      }
      out.push(h('div', { class: 'days', role: 'group', 'aria-label': 'Dates' }, S.days.map(function (d) {
        var f = fmtDay(d.date, tz);
        var free = d.slots.filter(function (s) { return s.available; }).length;
        return h('button', {
          class: 'day', type: 'button', id: 'tmsb-day-' + d.date, disabled: !free, 'aria-pressed': String(S.day === d.date),
          'aria-label': f.long + (free ? ', ' + free + ' times free' : (d.closedReason ? ', closed: ' + d.closedReason : ', no times free')),
          title: !free && d.closedReason ? 'Closed: ' + d.closedReason : null,
          on: { click: function () { S.day = d.date; S.slot = null; render(); } },
        }, [h('small', { text: f.dow }), h('b', { text: f.day }), h('small', { text: f.mon })]);
      })));
      var day = S.days.filter(function (d) { return d.date === S.day; })[0];
      var free = day ? day.slots.filter(function (s) { return s.available; }) : [];
      if (!free.length) {
        var anyFree = S.days.some(function (dd) { return dd.slots.some(function (x) { return x.available; }); });
        out.push(h('div', { class: 'empty', text: anyFree ? 'No free times on this day. Please pick another date.' : 'No free times this week. Try "Later" for the following week.' }));
      } else {
        out.push(h('div', { class: 'slots', role: 'group', 'aria-label': 'Times on ' + fmtDay(day.date).long }, free.map(function (s, i) {
          return h('button', {
            class: 'slot', type: 'button', id: 'tmsb-slot-' + i, 'aria-pressed': String(S.slot && S.slot.start === s.start),
            on: { click: function () { S.slot = { start: s.start, label: s.label, date: day.date }; S.error = ''; render(); } },
          }, [s.label]);
        })));
      }
      return out;
    }
    if (S.step === 2) {
      var F = S.form;
      function field(id, label, type, key, extra) {
        extra = extra || {};
        var input = h(type === 'textarea' ? 'textarea' : 'input', {
            id: 'tmsb-' + id, type: type === 'textarea' ? null : type, required: !extra.optional, autocomplete: extra.autocomplete || null,
            maxlength: extra.maxlength || null, placeholder: extra.placeholder || null, max: extra.max || null, 'data-autofocus': extra.autofocus ? '' : null,
            on: { input: function (e) { F[key] = e.target.value; } },
          });
        input.value = F[key]; // keep what they typed when the form re-renders
        return [h('label', { for: 'tmsb-' + id }, [label, extra.optional ? h('span', { class: 'opt', text: ' (optional)' }) : null]), input];
      }
      var nodes = [h('div', { class: 'summary' }, [
        h('b', { text: svc() ? svc().label : '' }), ' \u00b7 ', fmtDay(S.slot.date).long + ' at ' + S.slot.label,
      ])];
      nodes = nodes.concat(field('name', 'Full name', 'text', 'fullName', { autocomplete: 'name', maxlength: 200, autofocus: true }));
      nodes.push(h('div', { class: 'row' }, [
        h('div', null, field('dob', 'Date of birth', 'date', 'dob', { autocomplete: 'bday', max: new Date().toISOString().slice(0, 10) })),
        h('div', null, field('phone', 'Mobile number', 'tel', 'phone', { autocomplete: 'tel', placeholder: '+977 98XXXXXXXX', maxlength: 20 })),
      ]));
      nodes.push(h('label', { class: 'check' }, [
        h('input', { type: 'checkbox', id: 'tmsb-wasame', checked: F.waSame, on: { change: function (e) { F.waSame = e.target.checked; render(); } } }),
        h('span', { text: 'My WhatsApp number is the same as my mobile number' }),
      ]));
      if (!F.waSame) nodes = nodes.concat(field('wa', 'WhatsApp number', 'tel', 'whatsapp', { autocomplete: 'tel', maxlength: 20 }));
      nodes = nodes.concat(field('email', 'Email', 'email', 'email', { optional: true, autocomplete: 'email', maxlength: 254 }));
      nodes = nodes.concat(field('notes', 'Anything we should know?', 'textarea', 'notes', { optional: true, maxlength: 1000, placeholder: 'For example: referred by Dr. X, or best time to call you' }));
      nodes.push(h('p', { class: 'note', text: 'Please don\u2019t include detailed medical history here. A clinician will go through that with you in person.' }));
      // Honeypot: hidden from people and assistive tech; bots tend to fill it.
      nodes.push(h('div', { class: 'hp', 'aria-hidden': 'true' }, [
        h('label', { for: 'tmsb-website', text: 'Website' }),
        h('input', { id: 'tmsb-website', type: 'text', tabindex: '-1', autocomplete: 'off', value: F.website, on: { input: function (e) { F.website = e.target.value; } } }),
      ]));
      nodes.push(h('label', { class: 'check' }, [
        h('input', { type: 'checkbox', id: 'tmsb-consent', required: true, checked: F.contactConsent, on: { change: function (e) { F.contactConsent = e.target.checked; } } }),
        h('span', { text: 'I agree that the clinic may store these details and contact me about this appointment request.' }),
      ]));
      nodes.push(h('label', { class: 'check' }, [
        h('input', { type: 'checkbox', id: 'tmsb-waconsent', checked: F.whatsappConsent, on: { change: function (e) { F.whatsappConsent = e.target.checked; } } }),
        h('span', { text: 'Send me updates about this request on WhatsApp.' }),
      ]));
      return nodes;
    }
    // done
    var r = S.result;
    return [h('div', { class: 'done', role: 'status' }, [
      h('div', { class: 'tick', 'aria-hidden': 'true', text: '\u2713' }),
      h('h3', { text: 'Thank you' + (S.form.fullName ? ', ' + S.form.fullName.split(' ')[0] : '') }),
      h('div', { text: 'We\u2019ve received your request for' }),
      h('div', { style: 'font-weight:600;margin-top:4px', text: (svc() ? svc().label + ', ' : '') + (r.when || (fmtDay(S.slot.date).long + ' at ' + S.slot.label)) }),
      h('div', { class: 'ref', text: r.reference }),
      h('p', { class: 'note', text: 'Please keep this reference. Our team will contact you to confirm the appointment' + (S.form.whatsappConsent ? ', and we\u2019ve sent a WhatsApp message with these details.' : '.') + ' Your time is not final until the clinic confirms it.' }),
    ])];
  }

  function footFor() {
    if (!S.config || S.config.onlineBookingEnabled === false) return h('div', { class: 'foot' }, [h('span'), h('button', { class: 'ghost', type: 'button', on: { click: close } }, ['Close'])]);
    if (S.step === 0) return h('div', { class: 'foot' }, [h('span', { class: 'note', style: 'margin:0', text: 'In an emergency, please call your local emergency number.' })]);
    if (S.step === 3) return h('div', { class: 'foot' }, [h('span'), h('button', { class: 'primary', type: 'button', 'data-autofocus': '', on: { click: close } }, ['Done'])]);
    var back = h('button', { class: 'ghost', type: 'button', on: { click: function () { S.step -= 1; S.error = ''; render(); } } }, ['Back']);
    if (S.step === 1) {
      return h('div', { class: 'foot' }, [back, h('button', {
        class: 'primary', type: 'button', id: 'tmsb-continue', disabled: !S.slot,
        on: { click: function () { S.step = 2; S.error = ''; render(); } },
      }, ['Continue'])]);
    }
    return h('div', { class: 'foot' }, [back, h('button', {
      class: 'primary', type: 'button', id: 'tmsb-submit', disabled: S.busy, on: { click: submit },
    }, [S.busy ? 'Sending\u2026' : 'Request appointment'])]);
  }

  function validate() {
    var F = S.form;
    if (F.fullName.trim().length < 2) return 'Please enter your full name.';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(F.dob) || new Date(F.dob) >= new Date()) return 'Please enter your date of birth.';
    if (!/^\+?[0-9\- ]{6,20}$/.test(F.phone.trim())) return 'Please enter a valid mobile number (digits, spaces, dashes, optional +).';
    if (!F.waSame && !/^\+?[0-9\- ]{6,20}$/.test(F.whatsapp.trim())) return 'Please enter a valid WhatsApp number.';
    if (F.email.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(F.email.trim())) return 'Please enter a valid email address, or leave it blank.';
    if (!F.contactConsent) return 'Please tick the box to agree that the clinic may contact you.';
    return '';
  }

  function submit() {
    var problem = validate();
    if (problem) { S.error = problem; render(); return; }
    var F = S.form;
    S.busy = true; S.error = ''; render();
    var body = {
      service: S.service, slotStart: S.slot.start,
      fullName: F.fullName.trim(), dob: F.dob, phone: F.phone.trim(),
      email: F.email.trim() || undefined, notes: F.notes.trim() || undefined,
      contactConsent: true, whatsappConsent: !!F.whatsappConsent, website: F.website || undefined,
    };
    if (!F.waSame) body.whatsapp = F.whatsapp.trim();
    request('POST', '/public/booking/requests', body).then(function (res) {
      if (!S) return;
      S.busy = false; S.result = res; S.step = 3; render();
      try { host.dispatchEvent(new CustomEvent('tms-booking:submitted', { bubbles: true, composed: true, detail: { reference: res.reference } })); } catch (e) { /* ignore */ }
    }, function (e) {
      if (!S) return;
      S.busy = false; S.error = e.message;
      if (e.status === 409 || (e.status === 400 && /time|slot/i.test(e.message))) {
        // Slot was taken (or fell out of the booking window) while they typed: send them back to pick again.
        S.step = 1; S.slot = null; loadSlots(); S.error = e.message; return;
      }
      render();
    });
  }

  // ---------- auto-bind "Book now" buttons ----------
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-tms-book]') : null;
    if (!t) return;
    e.preventDefault();
    open({ service: t.getAttribute('data-service') || undefined });
  });

  window.TMSBooking = { open: open, close: close, version: '1.1.0' };
  try { document.dispatchEvent(new CustomEvent('tms-booking:ready')); } catch (e) { /* ignore */ }
})();

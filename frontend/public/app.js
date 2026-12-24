    // =========================================================================
    // APP STATE (filled from the backend API — no patient data lives in this file)
    // =========================================================================
    function createInitialState() {
      return {
        currentView: 'loading', // loading | login | otp_enroll | doctor_portal | patient_portal | admin_portal
        currentUser: null,      // { role, id, name, userId, regNo?, patientPublicId? }
        loginError: '',
        doctorTab: 'dashboard',
        adminTab: 'overview',
        bookingAdmin: null,
        bookingDraft: null,
        bookingPreview: null,
        patientTab: 'overview',
        selectedPatientId: null,
        patientDetailTab: 'overview',
        patientFilter: 'ALL',
        patientSearch: '',
        auditFilter: 'ALL',
        sidebarOpen: false,
        selectedScaleId: null,
        scaleTestInput: '{\n  "items": [2, 1, 2, 1, 2, 1, 2, 1, 1],\n  "distressFlag": false\n}',
        scaleTestResult: null,
        otpFlow: { step: 'enter_id', publicId: '', error: '', info: '' },
        ratingScales: [],
        doctors: [],
        patients: [],
        safetyAlerts: [],
        postponements: [],
        myPostponements: [],
        whatsappLogs: [],
        auditLogs: [],
        adminStats: { totalPatients: 0, totalDoctors: 0, openSafetyAlerts: 0, auditEvents: 0 },
        adminPatients: [],
        aeReports: [],
        aeFilter: 'PENDING',
        bookingRequests: [],
        bookingServices: [],
        bookingFilter: 'PENDING',
        screening: initialScreeningState()
      };
    }

    let state = createInitialState();
    let chartInstances = {};

    // =========================================================================
    // API CLIENT
    // =========================================================================
    // Same-origin by default (nginx proxies /api/v1 to the backend). Override with
    // window.TMS_API_BASE if the API is served elsewhere.
    const API_BASE = String(window.TMS_API_BASE || '/api/v1').replace(/\/$/, '');

    class ApiError extends Error {
      constructor(status, message, details) { super(message); this.status = status; this.details = details || null; }
    }

    async function api(path, { method = 'GET', body } = {}) {
      let res;
      try {
        res = await fetch(API_BASE + path, {
          method,
          credentials: 'same-origin',
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
          body: body !== undefined ? JSON.stringify(body) : undefined
        });
      } catch (_) {
        throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.');
      }
      let data = null;
      try { data = await res.json(); } catch (_) { /* empty body */ }
      if (!res.ok) {
        const msg = data && Array.isArray(data.details) && data.details.length
          ? data.details.map((d) => (d.path ? `${d.path}: ` : '') + d.message).join('; ')
          : (data && data.error) || `Request failed (${res.status})`;
        const isAuthCall = path.startsWith('/auth/login') || path.startsWith('/auth/otp') || path === '/auth/me';
        if (!isAuthCall && (res.status === 401 || (res.status === 403 && /portal access/i.test(msg)))) {
          sessionLost(res.status === 401 ? 'Your session has ended. Please sign in again.' : msg);
        }
        throw new ApiError(res.status, msg, data && Array.isArray(data.details) && data.details.length ? data.details : null);
      }
      return data;
    }

    function sessionLost(message) {
      const keep = state.currentView;
      state = createInitialState();
      state.currentView = 'login';
      state.loginError = message;
      if (keep !== 'login') render();
    }

    // Runs an async action, shows its error as a toast, and re-renders.
    async function run(fn, successMessage, type = 'success') {
      try {
        const out = await fn();
        if (successMessage) toast(typeof successMessage === 'function' ? successMessage(out) : successMessage, type);
        return out;
      } catch (err) {
        if (!(err instanceof ApiError && (err.status === 401))) toast(err.message || 'Something went wrong', 'alert');
        return undefined;
      } finally {
        render();
      }
    }

    // =========================================================================
    // FORMATTERS & MAPPERS (API rows -> view model used by the render functions)
    // =========================================================================
    const pad2 = (n) => String(n).padStart(2, '0');
    function fmtDateTime(v) {
      if (!v) return '';
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) return String(v);
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }
    function fmtDate(v) { return fmtDateTime(v).slice(0, 10); }
    function titleCase(s) { s = String(s || '').toLowerCase(); return s.charAt(0).toUpperCase() + s.slice(1); }
    // 'YYYY-MM-DD HH:mm' (local) -> ISO string with offset, for the API
    function localToIso(text) {
      const m = String(text || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
      if (!m) return null;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }

    function mapSession(s) {
      return {
        id: s.id,
        num: s.session_number,
        plannedDate: fmtDateTime(s.planned_at),
        actualDate: fmtDateTime(s.actual_at),
        status: titleCase(s.status),
        operator: s.operator_name || '',
        protocol: s.protocol_snapshot || '',
        params: (s.parameters_json && s.parameters_json.params) || '',
        discomfort: s.discomfort_score === null || s.discomfort_score === undefined ? null : Number(s.discomfort_score),
        experience: s.experience_rating,
        observations: s.doctor_observations || ''
      };
    }

    function mapAssessment(a) {
      return {
        id: a.id,
        instrument: a.scale_name,
        version: a.scale_version,
        type: a.assessment_type + (a.severity_label ? ` (${a.severity_label})` : ''),
        date: fmtDate(a.completed_at),
        score: Number(a.total_score),
        maxScore: Number(a.max_score),
        notes: a.clinical_comments || ''
      };
    }

    function mapDiagnosis(d) {
      return { version: d.version_no, label: d.label, code: d.code, date: fmtDate(d.created_at), author: d.author_name, reason: d.amendment_reason };
    }

    function mapPatientSummary(r, viewerDoctorId) {
      return {
        _summary: true,
        id: r.id,
        publicId: r.patient_public_id,
        name: r.full_name,
        dob: r.dob,
        age: ageFromDob(r.dob),
        status: r.status,
        whatsappConsent: r.whatsapp_consent,
        assignedDoctorId: viewerDoctorId,
        portalEnabled: r.portal_enabled,
        portalToggleMeta: { by: '', at: fmtDateTime(r.portal_toggled_at), reason: r.portal_toggle_reason || '' },
        indication: r.indication || r.current_diagnosis_label || '',
        coil: r.coil || '',
        protocolPace: r.protocol_pace || 'normal',
        protocol: r.protocol_summary || '',
        frequency: r.planned_frequency || '',
        plannedSessions: r.planned_session_count || 0,
        completedCount: r.completed_count || 0,
        nextAppointment: r.next_appointment ? fmtDateTime(r.next_appointment) : 'TBD',
        diagnosisHistory: r.current_diagnosis_label
          ? [{ version: r.diagnosis_version, label: r.current_diagnosis_label, code: r.current_diagnosis_code }]
          : [],
        sessions: [], assessments: [], adverseEffects: [], clinicalNotes: []
      };
    }

    function mapPatientDetail(d, assignedDoctorId) {
      const p = d.patient;
      const plan = d.plan || {};
      return {
        _summary: false,
        id: p.id,
        publicId: p.patient_public_id,
        name: p.full_name,
        dob: p.dob,
        age: ageFromDob(p.dob),
        gender: p.gender || '',
        mobile: p.mobile || '',
        whatsapp: p.whatsapp || '',
        whatsappConsent: p.whatsapp_consent,
        emergencyContact: p.emergency_contact || '',
        assignedDoctorId,
        primaryDoctorName: d.doctor ? d.doctor.full_name : '',
        portalEnabled: p.portal_enabled,
        portalToggleMeta: { by: p.portal_toggled_by_name || '', at: fmtDateTime(p.portal_toggled_at), reason: p.portal_toggle_reason || '' },
        status: p.status,
        indication: plan.indication || (d.diagnoses[0] && d.diagnoses[0].label) || '',
        coil: plan.coil || '',
        protocolPace: plan.protocol_pace || 'normal',
        protocol: plan.protocol_summary || '',
        frequency: plan.planned_frequency || '',
        plannedSessions: plan.planned_session_count || 0,
        nextAppointment: d.nextAppointment ? fmtDateTime(d.nextAppointment) : 'TBD',
        diagnosisHistory: d.diagnoses.map(mapDiagnosis),
        sessions: d.sessions.map(mapSession),
        assessments: d.assessments.map(mapAssessment),
        adverseEffects: d.adverseEffects.map((a) => ({
          id: a.id, date: fmtDate(a.created_at), category: a.category, severity: a.severity,
          description: a.description, status: a.doctor_review_status, doctorNote: a.doctor_note || '', reviewed: Boolean(a.reviewed_at)
        })),
        clinicalNotes: d.clinicalNotes.map((n) => ({ id: n.id, date: fmtDate(n.created_at), author: n.author_name, text: n.note_text }))
      };
    }

    function mapAlert(a) {
      return {
        id: a.id,
        patientId: a.patient_id,
        severity: a.severity,
        status: a.status,
        trigger: a.trigger_summary,
        createdAt: fmtDateTime(a.created_at),
        assignedDoctorId: a.assigned_doctor_id,
        actions: (a.actions || []).map((x) => ({ by: x.by, at: fmtDateTime(x.at), note: x.note }))
      };
    }

    function mapPostponement(r) {
      return {
        id: r.id,
        patientId: r.patient_id,
        sessionNum: r.session_number || '—',
        originalDate: fmtDateTime(r.original_date) || r.original_date,
        preferredDate: r.preferred_date || '',
        reason: r.reason,
        status: r.status,
        submittedAt: fmtDateTime(r.created_at),
        reviewedBy: r.reviewed_by_name || '',
        reviewNote: r.review_note || ''
      };
    }

    function mapScale(s) {
      return {
        id: s.id, name: s.name, code: s.code, version: s.version, licenseStatus: s.license_status,
        minAge: s.min_age, maxAge: s.max_age, maxScore: s.max_score, description: s.description || '', scoringCode: s.scoring_code
      };
    }

    function mapMessage(m) {
      return { id: m.id, patientPublicId: m.patient_public_id, template: m.template_name, status: m.status, sentAt: fmtDateTime(m.created_at), bodyPreview: m.body_preview };
    }

    // =========================================================================
    // DATA LOADERS
    // =========================================================================
    async function loadDoctorData() {
      const doctorId = state.currentUser.id;
      const [pts, alerts, posts, scales, msgs, aes, bookings] = await Promise.all([
        api('/patients'), api('/safety-alerts'), api('/postponements'), api('/scales'), api('/messages'), api('/adverse-effects'), api('/booking-requests'),
        loadDoctorScreening()
      ]);
      const detailed = new Map(state.patients.filter((p) => !p._summary).map((p) => [p.id, p]));
      state.patients = pts.patients.map((r) => {
        const summary = mapPatientSummary(r, doctorId);
        return detailed.has(r.id) ? detailed.get(r.id) : summary;
      });
      state.safetyAlerts = alerts.alerts.map(mapAlert);
      state.postponements = posts.postponements.map(mapPostponement);
      state.ratingScales = scales.scales.map(mapScale);
      if (!state.ratingScales.some((s) => s.id === state.selectedScaleId)) state.selectedScaleId = state.ratingScales[0] ? state.ratingScales[0].id : null;
      state.whatsappLogs = msgs.logs.map(mapMessage);
      state.bookingServices = bookings.services || [];
      state.bookingRequests = bookings.requests.map((b) => ({
        id: b.id, reference: b.reference, service: b.service,
        serviceLabel: (state.bookingServices.find((x) => x.id === b.service) || {}).label || b.service,
        defaultDiagnosis: (state.bookingServices.find((x) => x.id === b.service) || {}).defaultDiagnosis || null,
        when: fmtDateTime(b.preferred_start), whenIso: b.preferred_start,
        name: b.full_name, dob: b.dob, age: ageFromDob(b.dob), phone: b.phone, whatsapp: b.whatsapp, email: b.email || '',
        notes: b.notes || '', whatsappConsent: b.whatsapp_consent, status: b.status, submitted: fmtDateTime(b.created_at),
        handledBy: b.handled_by_name || '', handledAt: fmtDateTime(b.handled_at), handledNote: b.handled_note || '',
        linkedPatient: b.linked_patient_public_id || '', possibleExisting: b.possible_existing || []
      }));
      state.aeReports = aes.reports.map((r) => ({
        id: r.id, patientId: r.patient_id, patientName: r.patient_name, publicId: r.patient_public_id,
        category: r.category, severity: r.severity, description: r.description,
        status: r.doctor_review_status, doctorNote: r.doctor_note || '', reviewed: Boolean(r.reviewed_at),
        reviewedBy: r.reviewed_by_name || '', reviewedAt: fmtDateTime(r.reviewed_at), date: fmtDateTime(r.created_at)
      }));
    }

    async function loadPatientDetail(patientId) {
      const d = await api(`/patients/${encodeURIComponent(patientId)}`);
      const p = mapPatientDetail(d, state.currentUser.id);
      const i = state.patients.findIndex((x) => x.id === p.id);
      if (i >= 0) state.patients[i] = p; else state.patients.unshift(p);
      return p;
    }

    // Refresh one patient's chart plus the doctor's lists after a change.
    async function refreshDoctor(patientId) {
      await loadDoctorData();
      if (patientId) await loadPatientDetail(patientId);
    }

    async function loadPatientPortal() {
      const [d] = await Promise.all([api('/me/portal'), loadMyScreening()]);
      const p = mapPatientDetail(d, d.doctor ? d.doctor.id : null);
      state.patients = [p];
      state.doctors = d.doctor ? [{ id: d.doctor.id, name: d.doctor.full_name }] : [];
      state.myPostponements = (d.postponements || []).map(mapPostponement);
      state.currentUser.id = p.id;
    }

    async function loadAdminData() {
      const [stats, docs, logs, wa, pts, booking] = await Promise.all([
        api('/admin/stats'), api('/admin/doctors'), api('/admin/audit-logs'), api('/admin/whatsapp-logs'), api('/admin/patients'),
        api('/admin/booking-settings'), loadAdminScreening()
      ]);
      // Keep unsaved edits when the admin switches tabs and comes back.
      const keepDraft = state.bookingDraft && bsDirty();
      state.bookingAdmin = booking;
      if (!keepDraft) state.bookingDraft = JSON.parse(JSON.stringify(booking.settings));
      state.adminStats = stats;
      state.doctors = docs.doctors.map((d) => ({
        id: d.id, name: d.full_name, email: d.email, regNo: d.medical_reg_no, role: d.specialization,
        status: d.status, mfaEnabled: d.mfa_enabled, patientCount: d.patient_count
      }));
      state.auditLogs = logs.auditLogs.map((l) => ({
        id: l.id, ts: fmtDateTime(l.created_at), actor: l.actor_name, role: l.actor_role, action: l.action, resource: l.resource_id, detail: l.detail
      }));
      state.whatsappLogs = wa.logs.map(mapMessage);
      state.adminPatients = pts.patients.map((r) => ({
        id: r.id, publicId: r.patient_public_id, name: r.full_name, status: r.status, portalEnabled: r.portal_enabled,
        doctors: r.doctors || []
      }));
    }

    // Decide which portal to show for the signed-in user and load its data.
    async function enterPortal(user) {
      if (user.role === 'DOCTOR') {
        state.currentUser = { role: 'DOCTOR', id: user.doctorId, userId: user.id, name: user.name, regNo: user.regNo || '' };
        state.doctors = [{ id: user.doctorId, name: user.name, regNo: user.regNo || '' }];
        state.currentView = 'doctor_portal';
        state.doctorTab = 'dashboard';
        await loadDoctorData();
      } else if (user.role === 'PATIENT') {
        state.currentUser = { role: 'PATIENT', id: user.patientId, userId: user.id, name: user.name, patientPublicId: user.patientPublicId };
        state.currentView = 'patient_portal';
        state.patientTab = 'overview';
        await loadPatientPortal();
      } else {
        state.currentUser = { role: 'SUPER_ADMIN', id: user.id, userId: user.id, name: user.name };
        state.currentView = 'admin_portal';
        state.adminTab = 'overview';
        await loadAdminData();
      }
    }

    async function bootstrap() {
      try {
        const { user } = await api('/auth/me');
        await enterPortal(user);
      } catch (err) {
        state = createInitialState();
        state.currentView = 'login';
        if (err instanceof ApiError && err.status === 403) state.loginError = err.message;
        else if (err instanceof ApiError && err.status === 0) state.loginError = err.message;
      }
      render();
    }

    // =========================================================================
    // BRAINSWAY DEEP TMS COIL & PROTOCOL LIBRARY (Diagnosis Auto-Selection)
    // =========================================================================
    const TMS_COIL_PROTOCOLS = [
      {
        coil: 'H1',
        coilName: 'H1 Coil (Left DLPFC / Bilateral PFC)',
        depth: '1.8 cm subdural',
        diagnoses: [
          { match: ['major depressive', 'mdd', 'depression', 'f32', 'f33'], label: 'Major Depressive Disorder (MDD)', code: 'F33.1' },
          { match: ['anxious depression', 'anxious'], label: 'Anxious Depression', code: 'F32.1' },
          { match: ['late-life', 'elderly'], label: 'Late-Life Depression (68–86)', code: 'F32.9' }
        ],
        normal: {
          name: 'Standard HF Protocol (Normal)',
          summary: 'H1 Coil — Standard HF, 18 Hz, 120% MT, 1,980 pulses',
          frequency: '1 session/day × 5 days/week (6 weeks)',
          plannedSessions: 30,
          regulatory: 'FDA-cleared standard protocol'
        },
        rapid: {
          name: 'Accelerated iTBS (Rapid — AcciTBS)',
          summary: 'H1 Coil — Accelerated iTBS, 5 sessions/day (6 days / 2 wks), then 2/wk × 4 wks',
          frequency: '5 sessions/day (6 days within 2 wks) + 2 sessions 1 day/wk × 4 wks',
          plannedSessions: 38,
          regulatory: 'FDA-cleared Sep 2025 (adult MDD)'
        }
      },
      {
        coil: 'H7',
        coilName: 'H7 Coil (Medial PFC / Anterior Cingulate Cortex)',
        depth: '3.0 cm subdural',
        diagnoses: [
          { match: ['ocd', 'obsessive', 'compulsive', 'f42'], label: 'Obsessive-Compulsive Disorder (OCD)', code: 'F42.2' }
        ],
        normal: {
          name: 'Standard OCD Protocol (Normal)',
          summary: 'H7 Coil — Standard HF, 20 Hz, 100% MT, 2,000 pulses (+ provocation)',
          frequency: '1 session/day × 5 days/week (with symptom provocation)',
          plannedSessions: 29,
          regulatory: 'FDA-cleared standard protocol'
        },
        rapid: {
          name: 'Condensed Multi-Session (Rapid — Clinician-Directed)',
          summary: 'H7 Coil — Rapid 2–3 sessions/day, 20 Hz, 100% MT (+ provocation)',
          frequency: '2–3 sessions/day with inter-session interval (clinician approval)',
          plannedSessions: 29,
          regulatory: 'Clinician-directed schedule (non-standard)'
        }
      },
      {
        coil: 'H4',
        coilName: 'H4 Coil (Bilateral Lateral PFC / Insula)',
        depth: '1.5 cm subdural',
        diagnoses: [
          { match: ['smoking', 'nicotine', 'tobacco', 'f17'], label: 'Smoking Addiction / Cessation', code: 'F17.2' }
        ],
        normal: {
          name: 'Standard Smoking Cessation Protocol (Normal)',
          summary: 'H4 Coil — Standard HF, 10 Hz, 120% MT (+ cue-induced craving)',
          frequency: '5 days/week for 3 wks, then 1/wk for 3 wks',
          plannedSessions: 18,
          regulatory: 'FDA-cleared standard protocol'
        },
        rapid: {
          name: 'Condensed Cessation Schedule (Rapid — Clinician-Directed)',
          summary: 'H4 Coil — Rapid 2 sessions/day, 10 Hz, 120% MT (+ cue exposure)',
          frequency: '2 sessions/day over condensed schedule (clinician approval)',
          plannedSessions: 18,
          regulatory: 'Clinician-directed schedule (non-standard)'
        }
      }
    ];

    function matchCoilForDiagnosis(text) {
      const s = String(text || '').toLowerCase();
      // Specific indications (H7 OCD, H4 smoking) are checked before the broad H1 depression
      // keywords, so e.g. "OCD with comorbid depression" maps to H7 (matches backend).
      const order = ['H7', 'H4', 'H1'];
      for (const coil of order) {
        const entry = TMS_COIL_PROTOCOLS.find((e) => e.coil === coil);
        for (const dx of entry.diagnoses) {
          if (dx.match.some((k) => s.includes(k))) return entry;
        }
      }
      return TMS_COIL_PROTOCOLS[0];
    }

    // Coil for a patient is driven by the CURRENT diagnosis version only. Mixing in the
    // original indication text made an amended diagnosis (e.g. MDD -> OCD) snap back to H1.
    function coilEntryForPatient(p) {
      const dx = getCurrentDiagnosis(p);
      return matchCoilForDiagnosis(`${dx.label} ${dx.code}`);
    }

    function diagnosisOptionFor(text) {
      const s = String(text || '').toLowerCase();
      for (const entry of TMS_COIL_PROTOCOLS) {
        for (const dx of entry.diagnoses) {
          if (dx.label.toLowerCase() === s) return dx;
        }
      }
      return null;
    }

    function ageFromDob(dob) {
      const d = new Date(dob);
      if (Number.isNaN(d.getTime())) return null;
      const now = new Date();
      let age = now.getFullYear() - d.getFullYear();
      const m = now.getMonth() - d.getMonth();
      if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
      return age;
    }

    function nextWeekdayAt(hour, minute) {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(hour)}:${pad(minute)}`;
    }

    function nextScheduledSession(p) {
      return p.sessions
        .filter((s) => s.status === 'Scheduled')
        .sort((a, b) => a.num - b.num)[0] || null;
    }

    function latestAssessment(p) {
      return p.assessments.length ? p.assessments[p.assessments.length - 1] : null;
    }

    function getCurrentDiagnosis(p) {
      if (p && Array.isArray(p.diagnosisHistory) && p.diagnosisHistory.length > 0) {
        return p.diagnosisHistory[0];
      }
      return { version: 1, label: p?.indication || 'Unspecified', code: '—', date: '—', author: '—' };
    }

    // =========================================================================
    // HELPERS
    // =========================================================================
    function nowTimestamp() {
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function toast(message, type = 'info') {
      const container = document.getElementById('toast-container');
      if (!container) return;
      const colors = {
        info: 'bg-charcoal text-white',
        success: 'bg-[#5f527a] text-white',
        alert: 'bg-[#B9382C] text-white',
        warn: 'bg-[#8A5A12] text-white'
      };
      const el = document.createElement('div');
      el.className = `${colors[type] || colors.info} px-4 py-3 rounded-lg shadow-lg text-sm flex items-start gap-2.5 transition-opacity duration-200`;
      el.innerHTML = `<span class="flex-1">${escapeHtml(message)}</span><button class="opacity-75 hover:opacity-100 text-xs font-medium" aria-label="Dismiss">✕</button>`;
      el.querySelector('button').addEventListener('click', () => el.remove());
      container.appendChild(el);
      setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 220); }, 4200);
    }

    function getPatientById(id) {
      return state.patients.find((p) => p.id === id);
    }

    function getDoctorById(id) {
      return state.doctors.find((d) => d.id === id);
    }

    function getCompletedSessionsCount(p) {
      // List rows carry a server-side count; a fully loaded chart counts its sessions.
      if (p._summary) return Number(p.completedCount) || 0;
      return p.sessions.filter((s) => s.status === 'Completed').length;
    }

    function getAssignedPatientsForDoctor(doctorId) {
      return state.patients.filter((p) => p.assignedDoctorId === doctorId);
    }

    function destroyCharts() {
      Object.values(chartInstances).forEach((c) => { if (c && typeof c.destroy === 'function') c.destroy(); });
      chartInstances = {};
    }

    function closeModal() {
      document.getElementById('modal-root').innerHTML = '';
    }

    function openModal(html) {
      const root = document.getElementById('modal-root');
      root.innerHTML = `
        <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 overflow-y-auto" id="modal-backdrop">
          <div class="bg-white rounded-xl shadow-xl border border-[#e5dfea] w-full max-w-lg max-h-[90vh] overflow-y-auto">
            ${html}
          </div>
        </div>
      `;
      document.getElementById('modal-backdrop').addEventListener('click', (e) => {
        if (e.target.id === 'modal-backdrop') closeModal();
      });
    }

    function brandMark(size = 28) {
      return `
        <svg width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" aria-hidden="true">
          <rect width="32" height="32" rx="9" fill="#786ea3"/>
          <path d="M9 17.5C9 12.8 12.1 9.5 16 9.5C19.9 9.5 23 12.8 23 17.5C23 20.5 21.1 22.8 18.5 23.5M12.5 17.5C12.5 15.2 14.1 13.5 16 13.5C17.9 13.5 19.5 15.2 19.5 17.5" stroke="#fcf9f2" stroke-width="2" stroke-linecap="round"/>
          <circle cx="16" cy="18.5" r="2.2" fill="#f7c7db"/>
        </svg>
      `;
    }

    // =========================================================================
    // SIGN IN
    // =========================================================================
    function renderLoadingView() {
      return `<div class="min-h-screen flex items-center justify-center text-sm text-[#6b5a4e]">${brandMark(30)}<span class="ml-3">Loading…</span></div>`;
    }

    function renderLoginView() {
      return `
        <div class="min-h-screen flex flex-col" style="background: linear-gradient(135deg, #fcf5fc 0%, #f8eef8 40%, #fcf9f2 75%, #fcf5fc 100%);">
          <header class="frosted-header px-6 py-3.5 flex items-center justify-between sticky top-0 z-30">
            <div class="flex items-center gap-3">
              ${brandMark(30)}
              <div>
                <div class="font-display text-base font-semibold tracking-tight text-[#786ea3] leading-tight">BrainsWay Deep TMS</div>
                <div class="text-xs text-[#6b5a4e]">Clinical Patient Management Portal</div>
              </div>
            </div>
          </header>

          <main class="flex-1 flex items-center justify-center p-4 sm:p-8">
            <div class="w-full max-w-4xl grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
              <div class="lg:col-span-5 pt-2">
                <h1 class="text-3xl font-bold tracking-tight text-charcoal leading-tight">Clinical follow-up workspace</h1>
                <p class="mt-3 text-sm text-[#6b5a4e] leading-relaxed">
                  Doctors and clinic staff sign in with their clinic email. Patients sign in with their Patient ID (for example PT-1A2B-3C4D) after activating their portal by WhatsApp code.
                </p>
                <div class="mt-6 space-y-2.5 text-sm text-[#5a4a3f]">
                  <div class="flex items-center gap-2.5"><i data-lucide="lock" class="w-4 h-4 text-teal-deep shrink-0"></i><span>Each doctor sees only their assigned patients</span></div>
                  <div class="flex items-center gap-2.5"><i data-lucide="message-square" class="w-4 h-4 text-teal-deep shrink-0"></i><span>No clinical content is ever sent over WhatsApp</span></div>
                  <div class="flex items-center gap-2.5"><i data-lucide="shield-check" class="w-4 h-4 text-teal-deep shrink-0"></i><span>Every action is recorded in an append-only audit log</span></div>
                </div>
              </div>

              <div class="lg:col-span-7 bg-white rounded-2xl border border-[#e5dfea] p-6 sm:p-8 shadow-sm">
                <h2 class="text-lg font-semibold text-charcoal">Sign in</h2>
                <form id="login-form" class="mt-5 space-y-4" autocomplete="on">
                  <div>
                    <label for="login-id" class="block text-sm font-medium text-charcoal">Email or Patient ID</label>
                    <input id="login-id" name="loginId" required autocomplete="username" class="mt-1.5 w-full border border-[#d8cfe0] rounded-lg px-3 py-2.5 text-sm" />
                  </div>
                  <div>
                    <label for="login-pw" class="block text-sm font-medium text-charcoal">Password</label>
                    <input id="login-pw" name="password" type="password" required autocomplete="current-password" class="mt-1.5 w-full border border-[#d8cfe0] rounded-lg px-3 py-2.5 text-sm" />
                  </div>
                  ${state.loginError ? `<p class="text-xs text-alert-red font-medium" role="alert">${escapeHtml(state.loginError)}</p>` : ''}
                  <button type="submit" class="btn-primary w-full py-2.5 rounded-lg text-sm font-medium">Sign in</button>
                </form>
                <div class="mt-5 pt-5 border-t border-[#e5dfea]">
                  <button data-action="open-otp-flow" class="text-sm font-medium text-teal-deep hover:underline flex items-center gap-1.5">
                    <i data-lucide="key-round" class="w-4 h-4"></i> Patient: activate portal or reset password with a WhatsApp code
                  </button>
                </div>
              </div>
            </div>
          </main>
        </div>
      `;
    }

    // =========================================================================
    // PATIENT PORTAL ACTIVATION (WhatsApp OTP)
    // =========================================================================
    function renderOtpFlow() {
      const f = state.otpFlow;
      return `
        <div class="min-h-screen bg-cream flex flex-col">
          <header class="px-6 py-4 flex items-center justify-between border-b border-[#e5dfea] bg-white">
            <div class="flex items-center gap-2.5">${brandMark(26)}<span class="font-semibold text-sm">Activate Patient Portal</span></div>
            <button data-action="back-to-login" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Back to sign in</button>
          </header>
          <main class="flex-1 flex items-center justify-center p-4">
            <div class="bg-white border border-[#e5dfea] rounded-2xl p-6 sm:p-8 max-w-md w-full shadow-sm">
              ${f.step === 'enter_id' ? `
                <h1 class="text-xl font-bold text-charcoal">Get a verification code</h1>
                <p class="text-sm text-[#6b5a4e] mt-1">Enter the Patient ID your clinic gave you. If it is eligible, a 6-digit code will be sent to your registered WhatsApp number (valid 5 minutes).</p>
                <form id="otp-send-form" class="mt-5 space-y-3">
                  <label class="block text-sm font-medium text-charcoal" for="otp-public-id">Patient ID</label>
                  <input id="otp-public-id" name="publicId" required value="${escapeHtml(f.publicId)}" placeholder="PT-XXXX-XXXX" class="w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm uppercase tabular-nums" />
                  ${f.error ? `<p class="text-xs text-alert-red font-medium" role="alert">${escapeHtml(f.error)}</p>` : ''}
                  <button type="submit" class="btn-primary w-full py-2.5 rounded-lg text-sm font-medium">Send WhatsApp code</button>
                </form>
              ` : `
                <h1 class="text-xl font-bold text-charcoal">Enter code and choose a password</h1>
                ${f.info ? `<p class="text-sm text-[#6b5a4e] mt-1">${escapeHtml(f.info)}</p>` : ''}
                <form id="otp-verify-form" class="mt-5 space-y-3">
                  <div>
                    <label class="block text-sm font-medium text-charcoal" for="otp-code-input">6-digit code</label>
                    <input id="otp-code-input" name="code" required inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" placeholder="000000" class="mt-1.5 w-full border border-[#d8cfe0] rounded-lg px-3 py-2.5 text-center text-lg tracking-widest tabular-nums" />
                  </div>
                  <div>
                    <label class="block text-sm font-medium text-charcoal" for="otp-pw-input">New password (min 12 characters)</label>
                    <input id="otp-pw-input" name="password" type="password" required minlength="12" autocomplete="new-password" class="mt-1.5 w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm" />
                  </div>
                  <div>
                    <label class="block text-sm font-medium text-charcoal" for="otp-pw2-input">Confirm password</label>
                    <input id="otp-pw2-input" name="password2" type="password" required minlength="12" autocomplete="new-password" class="mt-1.5 w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm" />
                  </div>
                  ${f.error ? `<p class="text-xs text-alert-red font-medium" role="alert">${escapeHtml(f.error)}</p>` : ''}
                  <button type="submit" class="btn-primary w-full py-2.5 rounded-lg text-sm font-medium">Activate & sign in</button>
                </form>
                <button data-action="otp-restart" class="btn-secondary w-full mt-2 py-2 rounded-lg text-xs font-medium">Request another code</button>
              `}
            </div>
          </main>
        </div>
      `;
    }

    // =========================================================================
    // DOCTOR PORTAL
    // =========================================================================
    function renderDoctorPortal() {
      const doctor = getDoctorById(state.currentUser.id) || state.doctors[0];
      const assignedPatients = getAssignedPatientsForDoctor(doctor.id);
      const openAlerts = state.safetyAlerts.filter((a) => a.status !== 'ACTION_RECORDED' && a.assignedDoctorId === doctor.id);
      const pendingAe = state.aeReports.filter((r) => !r.reviewed);
      const pendingBookings = state.bookingRequests.filter((b) => b.status === 'PENDING');
      const pendingPostponements = state.postponements.filter((pr) => {
        const p = getPatientById(pr.patientId);
        return pr.status === 'PENDING' && p && p.assignedDoctorId === doctor.id;
      });

      const navItems = [
        { id: 'dashboard', icon: 'layout-dashboard', label: 'Dashboard' },
        { id: 'bookings', icon: 'calendar-plus', label: 'Website Bookings', badge: pendingBookings.length },
        { id: 'patients', icon: 'users', label: `Patients (${assignedPatients.length})` },
        { id: 'scales', icon: 'calculator', label: 'Rating Scales' },
        { id: 'screening', icon: 'clipboard-list', label: 'Screening Results', badge: scWaiting().length },
        { id: 'safety', icon: 'alert-triangle', label: 'Safety Alerts', badge: openAlerts.length },
        { id: 'postponements', icon: 'calendar-clock', label: 'Postponements', badge: pendingPostponements.length },
        { id: 'side_effects', icon: 'activity', label: 'Side-effect Reports', badge: pendingAe.length },
        { id: 'whatsapp', icon: 'message-square', label: 'WhatsApp Logs' }
      ];

      let mainContent = '';
      if (state.doctorTab === 'dashboard') {
        mainContent = renderDoctorDashboard(doctor, assignedPatients, openAlerts, pendingPostponements);
      } else if (state.doctorTab === 'patients') {
        mainContent = renderDoctorPatientList(assignedPatients);
      } else if (state.doctorTab === 'patient_detail') {
        const p = getPatientById(state.selectedPatientId);
        if (!p || p.assignedDoctorId !== doctor.id) {
          mainContent = `<div class="bg-white rounded-xl border border-[#e5dfea] p-8 text-center">
            <i data-lucide="shield-off" class="w-8 h-8 text-alert-red mx-auto"></i>
            <h2 class="text-lg font-semibold mt-3">403 — Access restricted</h2>
            <p class="text-sm text-[#6b5a4e] mt-1">This patient is not assigned to your clinical account. Backend RBAC blocks unauthorized cross-doctor reads.</p>
            <button data-action="doctor-tab" data-tab="patients" class="btn-secondary mt-4 px-4 py-2 rounded-lg text-sm">Return to assigned patients</button>
          </div>`;
        } else {
          mainContent = renderPatientDetailForDoctor(p);
        }
      } else if (state.doctorTab === 'safety') {
        mainContent = renderSafetyAlertsView(openAlerts, doctor);
      } else if (state.doctorTab === 'postponements') {
        mainContent = renderPostponementsView(doctor);
      } else if (state.doctorTab === 'scales') {
        mainContent = renderRatingScaleBuilderView();
      } else if (state.doctorTab === 'screening') {
        mainContent = renderDoctorScreening();
      } else if (state.doctorTab === 'bookings') {
        mainContent = renderBookingsView();
      } else if (state.doctorTab === 'side_effects') {
        mainContent = renderSideEffectsView();
      } else if (state.doctorTab === 'whatsapp') {
        mainContent = renderWhatsAppLogsView();
      }

      return `
        <div class="min-h-screen flex bg-cream">
          <!-- Mobile Sidebar Backdrop -->
          ${state.sidebarOpen ? `<div data-action="toggle-sidebar" class="fixed inset-0 bg-black/30 z-30 lg:hidden"></div>` : ''}

          <!-- Sidebar -->
          <aside class="no-print fixed lg:static inset-y-0 left-0 z-40 w-64 bg-white border-r border-[#e5dfea] flex flex-col transform transition-transform duration-200 ${state.sidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}">
            <div class="px-5 py-4 border-b border-[#e5dfea] flex items-center gap-2.5">
              ${brandMark(28)}
              <div class="min-w-0">
                <div class="text-sm font-semibold text-charcoal truncate">Deep TMS Portal</div>
                <div class="text-xs text-[#6b5a4e]">Doctor Workspace</div>
              </div>
            </div>
            <nav class="flex-1 p-3 space-y-1">
              ${navItems.map((item) => `
                <button data-action="doctor-tab" data-tab="${item.id}" class="nav-item w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-sm text-[#5a4a3f] hover:bg-[#F5F3EC] ${state.doctorTab === item.id || (item.id === 'patients' && state.doctorTab === 'patient_detail') ? 'active' : ''}">
                  <span class="flex items-center gap-2.5"><i data-lucide="${item.icon}" class="w-4 h-4"></i><span>${escapeHtml(item.label)}</span></span>
                  ${item.badge > 0 ? `<span class="text-xs font-semibold px-1.5 py-0.5 rounded-full tabular-nums ${item.id === 'safety' ? 'bg-alert-red text-white' : 'bg-softblue/40 text-charcoal'}">${item.badge}</span>` : ''}
                </button>
              `).join('')}
            </nav>
            <div class="p-4 border-t border-[#e5dfea] space-y-2.5">
              <div class="text-xs">
                <div class="font-semibold text-charcoal">${escapeHtml(doctor.name)}</div>
                <div class="text-[#6b5a4e]">${escapeHtml(doctor.regNo || '')}</div>
              </div>
              <button data-action="open-register-patient" class="btn-primary w-full py-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5">
                <i data-lucide="user-plus" class="w-3.5 h-3.5"></i> Register patient
              </button>
              <button data-action="logout" class="btn-secondary w-full py-1.5 rounded-lg text-xs font-medium">Sign out</button>
            </div>
          </aside>

          <!-- Main Area -->
          <div class="flex-1 flex flex-col min-w-0">
            <header class="frosted-header no-print h-14 px-4 lg:px-6 flex items-center justify-between gap-3 sticky top-0 z-20">
              <div class="flex items-center gap-3 min-w-0">
                <button data-action="toggle-sidebar" class="lg:hidden p-1.5 rounded-lg hover:bg-[#F2EFE7]" aria-label="Toggle menu">
                  <i data-lucide="menu" class="w-5 h-5"></i>
                </button>
                <span class="text-sm font-medium text-charcoal truncate">${escapeHtml(state.doctorTab === 'patient_detail' ? 'Clinical Patient Record' : navItems.find((n) => n.id === state.doctorTab)?.label || 'Dashboard')}</span>
              </div>
              <div class="flex items-center gap-2">
                <button data-action="doctor-tab" data-tab="${escapeHtml(state.doctorTab === 'patient_detail' ? 'patients' : state.doctorTab)}" class="hidden sm:inline-flex btn-secondary text-xs px-2.5 py-1.5 rounded-lg">Refresh</button>
              </div>
            </header>
            <main class="flex-1 p-4 lg:p-6 max-w-6xl w-full mx-auto">
              ${mainContent}
            </main>
          </div>
        </div>
      `;
    }

    function renderDoctorDashboard(doctor, assignedPatients, openAlerts, pendingPostponements) {
      return `
        ${openAlerts.length > 0 ? `
          <div class="mb-5 p-4 rounded-xl bg-alert-bg border border-alert-border flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-start gap-3">
              <i data-lucide="alert-triangle" class="w-5 h-5 text-alert-red shrink-0 mt-0.5"></i>
              <div>
                <div class="text-sm font-semibold text-[#8E271E]">${openAlerts.length} priority clinical safety alert${openAlerts.length > 1 ? 's' : ''} requiring review</div>
                <div class="text-xs text-[#6B2F2A] mt-0.5">Clinician acknowledgment and documented action are required. Automated scores never clear a patient as safe.</div>
              </div>
            </div>
            <button data-action="doctor-tab" data-tab="safety" class="px-3.5 py-2 rounded-lg bg-alert-red text-white text-xs font-semibold hover:bg-[#9E2D22] transition-colors">Review alerts</button>
          </div>
        ` : ''}

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
          <div class="bg-white rounded-xl border border-[#e5dfea] p-4">
            <div class="text-xs text-[#6b5a4e]">Assigned patients</div>
            <div class="text-2xl font-bold text-charcoal mt-1 tabular-nums">${assignedPatients.length}</div>
          </div>
          <div class="bg-white rounded-xl border border-[#e5dfea] p-4">
            <div class="text-xs text-[#6b5a4e]">Open safety alerts</div>
            <div class="text-2xl font-bold ${openAlerts.length > 0 ? 'text-alert-red' : 'text-teal-deep'} mt-1 tabular-nums">${openAlerts.length}</div>
          </div>
          <div class="bg-white rounded-xl border border-[#e5dfea] p-4">
            <div class="text-xs text-[#6b5a4e]">Pending postponements</div>
            <div class="text-2xl font-bold text-charcoal mt-1 tabular-nums">${pendingPostponements.length}</div>
          </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <section class="lg:col-span-7 bg-white rounded-xl border border-[#e5dfea] overflow-hidden">
            <div class="px-5 py-4 border-b border-[#e5dfea] flex items-center justify-between">
              <h2 class="text-sm font-semibold text-charcoal">Assigned patient roster</h2>
              <button data-action="open-register-patient" class="text-xs font-medium text-teal-deep hover:underline">+ Register patient</button>
            </div>
            <div class="divide-y divide-[#efe9f3]">
              ${assignedPatients.map((p) => {
                const completed = getCompletedSessionsCount(p);
                const dx = getCurrentDiagnosis(p);
                const coilEntry = coilEntryForPatient(p);
                return `
                  <div class="px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-[#faf7f1]">
                    <div class="min-w-0">
                      <div class="text-sm font-semibold text-charcoal flex items-center gap-2 flex-wrap">
                        <span>${escapeHtml(p.name)}</span>
                        <span class="text-xs font-normal text-[#6b5a4e] tabular-nums">${escapeHtml(p.publicId)}</span>
                      </div>
                      <div class="text-xs text-teal-deep font-medium mt-0.5 truncate">Dx: ${escapeHtml(dx.label)} (${escapeHtml(dx.code)})</div>
                      <div class="text-xs text-[#6b5a4e] mt-0.5 truncate">${escapeHtml(p.coil || coilEntry.coil)} Coil (${escapeHtml(p.protocolPace === 'rapid' ? 'Rapid' : 'Normal')}) • ${completed}/${p.plannedSessions} sessions</div>
                    </div>
                    <div class="flex items-center gap-3 shrink-0">
                      <span class="text-xs font-medium px-2 py-0.5 rounded-full ${p.portalEnabled ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-[#F3ECEB] text-[#8E271E]'}">${p.portalEnabled ? 'Portal On' : 'Portal Off'}</span>
                      <button data-action="open-patient" data-id="${p.id}" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Open chart</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </section>

          <section class="lg:col-span-5 bg-white rounded-xl border border-[#e5dfea] overflow-hidden">
            <div class="px-5 py-4 border-b border-[#e5dfea]">
              <h2 class="text-sm font-semibold text-charcoal">Pending postponement requests</h2>
            </div>
            ${pendingPostponements.length === 0 ? `<div class="p-6 text-sm text-[#6b5a4e]">No pending requests.</div>` : `
              <div class="divide-y divide-[#efe9f3]">
                ${pendingPostponements.map((pr) => {
                  const p = getPatientById(pr.patientId);
                  return `
                    <div class="p-4">
                      <div class="flex items-center justify-between text-sm">
                        <span class="font-semibold text-charcoal">${escapeHtml(p.name)}</span>
                        <span class="text-xs text-[#6b5a4e] tabular-nums">Session #${pr.sessionNum}</span>
                      </div>
                      <div class="text-xs text-[#6b5a4e] mt-1">Original: <span class="tabular-nums">${escapeHtml(pr.originalDate)}</span> → Preferred: <span class="tabular-nums">${escapeHtml(pr.preferredDate || 'Flexible')}</span></div>
                      <div class="text-xs text-charcoal mt-1.5 bg-cream rounded-lg px-2.5 py-2">${escapeHtml(pr.reason)}</div>
                      <div class="mt-3 flex gap-2">
                        <button data-action="decide-postponement" data-id="${pr.id}" data-decision="APPROVED" class="btn-primary text-xs px-3 py-1.5 rounded-lg">Approve & reschedule</button>
                        <button data-action="decide-postponement" data-id="${pr.id}" data-decision="REJECTED" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Reject</button>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            `}
          </section>
        </div>
      `;
    }

    function renderDoctorPatientList(assignedPatients) {
      const q = state.patientSearch.trim().toLowerCase();
      const filtered = assignedPatients.filter((p) => {
        const matchesSearch = !q || p.name.toLowerCase().includes(q) || p.publicId.toLowerCase().includes(q) || p.indication.toLowerCase().includes(q);
        const matchesStatus = state.patientFilter === 'ALL' || (state.patientFilter === 'ON' && p.portalEnabled) || (state.patientFilter === 'OFF' && !p.portalEnabled);
        return matchesSearch && matchesStatus;
      });
      return `
        <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div class="flex flex-wrap items-center gap-2 flex-1 min-w-[220px]">
            <input id="patient-search-input" value="${escapeHtml(state.patientSearch)}" type="search" placeholder="Search by name, ID, or indication..." class="w-full sm:w-72 bg-white border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm" />
            <select id="patient-filter-select" class="bg-white border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm">
              <option value="ALL" ${state.patientFilter === 'ALL' ? 'selected' : ''}>All portal states</option>
              <option value="ON" ${state.patientFilter === 'ON' ? 'selected' : ''}>Portal On</option>
              <option value="OFF" ${state.patientFilter === 'OFF' ? 'selected' : ''}>Portal Off</option>
            </select>
          </div>
          <button data-action="open-register-patient" class="btn-primary text-xs font-medium px-4 py-2 rounded-lg">+ Register patient</button>
        </div>
        <div class="bg-white rounded-xl border border-[#e5dfea] overflow-x-auto">
          <table class="w-full text-left text-sm min-w-[640px]">
            <thead class="bg-[#faf7f1] border-b border-[#e5dfea] text-xs font-medium text-[#6b5a4e]">
              <tr>
                <th class="px-4 py-3">Patient</th>
                <th class="px-4 py-3">Current Diagnosis</th>
                <th class="px-4 py-3">Coil / Protocol</th>
                <th class="px-4 py-3">Progress</th>
                <th class="px-4 py-3">Next appointment</th>
                <th class="px-4 py-3">Portal access</th>
                <th class="px-4 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#efe9f3]">
              ${filtered.map((p) => {
                const dx = getCurrentDiagnosis(p);
                const coilEntry = coilEntryForPatient(p);
                return `
                <tr class="hover:bg-[#faf7f1]">
                  <td class="px-4 py-3">
                    <div class="font-semibold text-charcoal">${escapeHtml(p.name)}</div>
                    <div class="text-xs text-[#6b5a4e] tabular-nums">${escapeHtml(p.publicId)}</div>
                  </td>
                  <td class="px-4 py-3 text-xs">
                    <div class="font-semibold text-charcoal">${escapeHtml(dx.label)}</div>
                    <div class="text-[#6b5a4e]">ICD: ${escapeHtml(dx.code)} • v${dx.version}</div>
                  </td>
                  <td class="px-4 py-3 text-xs">
                    <span class="font-medium text-teal-deep">${escapeHtml(p.coil || coilEntry.coil)} Coil</span>
                    <div class="text-[#6b5a4e]">${escapeHtml(p.protocolPace === 'rapid' ? 'Rapid (Accelerated)' : 'Normal (Standard)')}</div>
                  </td>
                  <td class="px-4 py-3 text-xs tabular-nums">${getCompletedSessionsCount(p)} / ${p.plannedSessions}</td>
                  <td class="px-4 py-3 text-xs tabular-nums">${escapeHtml(p.nextAppointment)}</td>
                  <td class="px-4 py-3">
                    <span class="text-xs font-medium px-2 py-0.5 rounded-full ${p.portalEnabled ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-[#F3ECEB] text-[#8E271E]'}">${p.portalEnabled ? 'Active' : 'Revoked'}</span>
                  </td>
                  <td class="px-4 py-3 text-right">
                    <button data-action="open-patient" data-id="${p.id}" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Open chart</button>
                  </td>
                </tr>`;
              }).join('') || `<tr><td colspan="7" class="px-4 py-8 text-center text-sm text-[#6b5a4e]">No matching assigned patients found.</td></tr>`}
            </tbody>
          </table>
        </div>
      `;
    }

    function renderPatientDetailForDoctor(p) {
      const doctor = getDoctorById(p.assignedDoctorId);
      const completed = getCompletedSessionsCount(p);
      const tabs = [
        { id: 'overview', label: 'Overview' },
        { id: 'sessions', label: `Sessions (${p.sessions.length})` },
        { id: 'scales', label: 'Rating Scales' },
        { id: 'screening', label: 'Screening' },
        { id: 'notes', label: 'Notes & History' }
      ];

      return `
        <div class="mb-4 no-print">
          <button data-action="doctor-tab" data-tab="patients" class="text-xs font-medium text-teal-deep hover:underline flex items-center gap-1">
            <i data-lucide="arrow-left" class="w-3.5 h-3.5"></i> Back to patients
          </button>
        </div>

        <div class="bg-white rounded-xl border border-[#e5dfea] p-5 mb-5">
          <div class="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h1 class="text-xl font-bold text-charcoal">${escapeHtml(p.name)}</h1>
              <div class="mt-1.5 flex flex-wrap items-center gap-2">
                <span class="text-xs font-semibold px-2.5 py-1 rounded-lg bg-[#f4eff8] text-[#5f527a] border border-[#ddd4e6]">Diagnosis: ${escapeHtml(getCurrentDiagnosis(p).label)} (${escapeHtml(getCurrentDiagnosis(p).code)})</span>
                <span class="text-xs font-medium px-2 py-1 rounded-lg bg-[#EBF2F8] text-[#2B5D84]">${escapeHtml(p.coil || coilEntryForPatient(p).coil)} Coil • ${escapeHtml(p.protocolPace === 'rapid' ? 'Rapid' : 'Normal')}</span>
              </div>
              <div class="text-xs text-[#6b5a4e] mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <span class="tabular-nums font-medium text-charcoal">${escapeHtml(p.publicId)}</span>
                <span>DOB: ${escapeHtml(p.dob)} (${p.age}y)</span>
                <span>Primary doctor: ${escapeHtml(p.primaryDoctorName || doctor?.name || 'Unassigned')}</span>
              </div>
              <div class="text-xs text-[#5a4a3f] mt-1.5">${escapeHtml(p.protocol)}</div>
            </div>
            <div class="flex flex-wrap items-center gap-3 no-print">
              <div class="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-cream border border-[#e5dfea]">
                <span class="text-xs font-medium text-charcoal">Patient Portal</span>
                <button data-action="toggle-portal-access" data-id="${p.id}" role="switch" aria-checked="${p.portalEnabled}" class="toggle-track relative inline-flex h-5 w-10 items-center rounded-full ${p.portalEnabled ? 'bg-teal-deep' : 'bg-[#BDBAB0]'}">
                  <span class="toggle-thumb inline-block h-3.5 w-3.5 transform rounded-full bg-white ${p.portalEnabled ? 'translate-x-5' : 'translate-x-1'}"></span>
                </button>
                <span class="text-xs font-semibold ${p.portalEnabled ? 'text-[#3F6344]' : 'text-alert-red'}">${p.portalEnabled ? 'ON' : 'OFF'}</span>
              </div>
              <button data-action="export-pdf-summary" data-id="${p.id}" class="btn-secondary text-xs font-medium px-3 py-2 rounded-lg flex items-center gap-1.5">
                <i data-lucide="file-down" class="w-3.5 h-3.5"></i> Export audited PDF
              </button>
            </div>
          </div>
          ${!p.portalEnabled ? `
            <div class="mt-3 p-2.5 rounded-lg bg-alert-bg border border-alert-border text-xs text-[#8E271E]">
              Portal access revoked by ${escapeHtml(p.portalToggleMeta.by)} (${escapeHtml(p.portalToggleMeta.at)}): ${escapeHtml(p.portalToggleMeta.reason)}. All clinical records remain preserved.
            </div>
          ` : ''}
        </div>

        <div class="border-b border-[#e5dfea] mb-5 flex gap-1 overflow-x-auto no-print">
          ${tabs.map((t) => `
            <button data-action="patient-detail-tab" data-tab="${t.id}" class="px-4 py-2.5 text-sm font-medium border-b-2 whitespace-nowrap transition-colors ${state.patientDetailTab === t.id ? 'border-teal-deep text-teal-deep' : 'border-transparent text-[#6b5a4e] hover:text-charcoal'}">${escapeHtml(t.label)}</button>
          `).join('')}
        </div>

        ${state.patientDetailTab === 'overview' ? `
          <div class="hero-banner-tms rounded-2xl shadow-card p-5 mb-5 flex flex-wrap items-center justify-between gap-4">
            <div>
              <div class="font-display text-sm font-semibold text-white">BrainsWay Deep TMS Auto-Selected Protocol</div>
              <div class="text-xs text-white/90 mt-1">
                Auto-matched from diagnosis <strong>${escapeHtml(getCurrentDiagnosis(p).label)}</strong> → <strong>${escapeHtml(coilEntryForPatient(p).coilName)}</strong> (${escapeHtml(coilEntryForPatient(p).depth)})
              </div>
              <div class="text-xs text-white/80 mt-1">${escapeHtml(coilEntryForPatient(p)[p.protocolPace === 'rapid' ? 'rapid' : 'normal'].regulatory)}</div>
            </div>
            <div class="inline-flex rounded-lg border border-[#d8cfe0] p-0.5 bg-cream no-print">
              <button data-action="set-protocol-pace" data-id="${p.id}" data-pace="normal" class="px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${p.protocolPace !== 'rapid' ? 'bg-teal-deep text-white' : 'text-[#5a4a3f] hover:bg-white'}">Normal (Standard)</button>
              <button data-action="set-protocol-pace" data-id="${p.id}" data-pace="rapid" class="px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${p.protocolPace === 'rapid' ? 'bg-teal-deep text-white' : 'text-[#5a4a3f] hover:bg-white'}">Rapid (Accelerated)</button>
            </div>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-4 mb-5">
            <div class="bg-white rounded-xl border border-[#e5dfea] p-4">
              <div class="text-xs text-[#6b5a4e]">Treatment progress</div>
              <div class="text-2xl font-bold tabular-nums mt-1">${completed} / ${p.plannedSessions}</div>
              <div class="w-full h-2 bg-[#efe9f3] rounded-full mt-2 overflow-hidden"><div class="h-full bg-teal-deep rounded-full" style="width:${Math.min(100, Math.round((completed / p.plannedSessions) * 100))}%"></div></div>
            </div>
            <div class="bg-white rounded-xl border border-[#e5dfea] p-4">
              <div class="text-xs text-[#6b5a4e]">Next appointment</div>
              <div class="text-base font-semibold tabular-nums mt-1.5">${escapeHtml(p.nextAppointment)}</div>
              <div class="text-xs text-[#6b5a4e] mt-1">${escapeHtml(p.frequency)}</div>
            </div>
            <div class="bg-white rounded-xl border border-[#e5dfea] p-4">
              <div class="text-xs text-[#6b5a4e]">Latest rating score (demo scale)</div>
              <div class="text-2xl font-bold tabular-nums mt-1">${latestAssessment(p) ? latestAssessment(p).score : '—'} <span class="text-xs font-normal text-[#6b5a4e]">/ ${latestAssessment(p) ? latestAssessment(p).maxScore : '—'}</span></div>
              <div class="text-xs text-[#6b5a4e] mt-1">${p.assessments.length ? escapeHtml(p.assessments[p.assessments.length - 1].type) : 'None yet'}</div>
            </div>
          </div>
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div class="bg-white rounded-xl border border-[#e5dfea] p-5">
              <h3 class="text-sm font-semibold text-charcoal mb-3">Longitudinal rating-scale trend</h3>
              <div class="relative h-64"><canvas id="doctor-scale-chart"></canvas></div>
            </div>
            <div class="bg-white rounded-xl border border-[#e5dfea] p-5">
              <h3 class="text-sm font-semibold text-charcoal mb-3">Session discomfort trend (0–10)</h3>
              <div class="relative h-64"><canvas id="doctor-discomfort-chart"></canvas></div>
            </div>
          </div>
        ` : state.patientDetailTab === 'sessions' ? `
          <div class="flex justify-end mb-4 no-print">
            <button data-action="open-book-session" data-id="${p.id}" class="btn-secondary text-xs font-medium px-4 py-2 rounded-lg mr-2">+ Book next session</button>
            <button data-action="open-log-session" data-id="${p.id}" class="btn-primary text-xs font-medium px-4 py-2 rounded-lg">+ Record Deep TMS session</button>
          </div>
          <div class="bg-white rounded-xl border border-[#e5dfea] overflow-x-auto">
            <table class="w-full text-left text-sm min-w-[680px]">
              <thead class="bg-[#faf7f1] border-b border-[#e5dfea] text-xs font-medium text-[#6b5a4e]">
                <tr>
                  <th class="px-4 py-3">#</th>
                  <th class="px-4 py-3">Date</th>
                  <th class="px-4 py-3">Status</th>
                  <th class="px-4 py-3">Protocol / Parameters</th>
                  <th class="px-4 py-3">Discomfort</th>
                  <th class="px-4 py-3">Observations</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-[#efe9f3]">
                ${p.sessions.map((s) => `
                  <tr>
                    <td class="px-4 py-3 font-medium tabular-nums">${s.num}</td>
                    <td class="px-4 py-3 text-xs tabular-nums">${escapeHtml(s.actualDate || s.plannedDate)}</td>
                    <td class="px-4 py-3"><span class="text-xs font-medium px-2 py-0.5 rounded-full ${s.status === 'Completed' ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-[#EBF2F8] text-[#2B5D84]'}">${escapeHtml(s.status)}</span></td>
                    <td class="px-4 py-3 text-xs">${escapeHtml(s.protocol)}<div class="text-[#6b5a4e]">${escapeHtml(s.params)}</div></td>
                    <td class="px-4 py-3 text-xs tabular-nums">${s.discomfort !== null && s.discomfort !== undefined ? s.discomfort + ' / 10' : '—'}</td>
                    <td class="px-4 py-3 text-xs text-[#5a4a3f]">${escapeHtml(s.observations || 'Pending completion')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : state.patientDetailTab === 'screening' ? renderPatientScreeningTab(p) : state.patientDetailTab === 'scales' ? `
          <div class="flex flex-wrap justify-between items-center gap-3 mb-4 no-print">
            <button data-action="doctor-tab" data-tab="scales" class="text-xs font-medium text-teal-deep hover:underline">Manage custom scales & executable scoring code →</button>
            <button data-action="open-administer-scale" data-id="${p.id}" class="btn-primary text-xs font-medium px-4 py-2 rounded-lg">+ Administer rating scale</button>
          </div>
          <div class="bg-white rounded-xl border border-[#e5dfea] p-5 mb-5">
            <h3 class="text-sm font-semibold text-charcoal">Baseline vs. interim comparison</h3>
            <p class="text-xs text-[#6b5a4e] mt-0.5 mb-3">Copyrighted instrument items (e.g. BDI-II) are not included without license confirmation. Scores never replace clinical judgment.</p>
            <div class="relative h-72"><canvas id="doctor-scale-chart"></canvas></div>
          </div>
          <div class="bg-white rounded-xl border border-[#e5dfea] overflow-x-auto">
            <table class="w-full text-left text-sm min-w-[540px]">
              <thead class="bg-[#faf7f1] border-b border-[#e5dfea] text-xs font-medium text-[#6b5a4e]">
                <tr><th class="px-4 py-3">Date</th><th class="px-4 py-3">Type</th><th class="px-4 py-3">Score</th><th class="px-4 py-3">Clinical Comments</th></tr>
              </thead>
              <tbody class="divide-y divide-[#efe9f3]">
                ${p.assessments.map((a) => `
                  <tr>
                    <td class="px-4 py-3 text-xs tabular-nums">${escapeHtml(a.date)}</td>
                    <td class="px-4 py-3 text-xs font-medium">${escapeHtml(a.type)}</td>
                    <td class="px-4 py-3 text-sm font-semibold tabular-nums">${a.score} / ${a.maxScore}</td>
                    <td class="px-4 py-3 text-xs text-[#5a4a3f]">${escapeHtml(a.notes)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : `
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div class="bg-white rounded-xl border border-[#e5dfea] p-5">
              <div class="flex items-center justify-between mb-3">
                <h3 class="text-sm font-semibold text-charcoal">Diagnosis version history (immutable)</h3>
                <button data-action="open-amend-diagnosis" data-id="${p.id}" class="text-xs font-medium text-teal-deep hover:underline">+ Amend with reason</button>
              </div>
              <div class="space-y-3">
                ${p.diagnosisHistory.map((d) => `
                  <div class="p-3 rounded-lg bg-cream border border-[#e5dfea] text-xs">
                    <div class="font-semibold text-charcoal">v${d.version} — ${escapeHtml(d.label)} (${escapeHtml(d.code)})</div>
                    <div class="text-[#6b5a4e] mt-1">${escapeHtml(d.date)} • ${escapeHtml(d.author)} • Reason: ${escapeHtml(d.reason)}</div>
                  </div>
                `).join('')}
              </div>
            </div>
            <div class="bg-white rounded-xl border border-[#e5dfea] p-5">
              <h3 class="text-sm font-semibold text-charcoal mb-3">Internal clinical notes (staff-only)</h3>
              <div class="space-y-2.5 mb-4">
                ${p.clinicalNotes.map((n) => `
                  <div class="p-3 rounded-lg bg-[#faf7f1] border border-[#efe9f3] text-xs">
                    <div class="text-[#6b5a4e]">${escapeHtml(n.date)} • ${escapeHtml(n.author)}</div>
                    <div class="text-charcoal mt-1">${escapeHtml(n.text)}</div>
                  </div>
                `).join('') || `<div class="text-xs text-[#6b5a4e]">No notes yet.</div>`}
              </div>
              <form id="add-note-form" data-patient-id="${p.id}" class="space-y-2">
                <textarea name="note" rows="2" placeholder="Add internal clinical observation (hidden from patient portal)..." class="w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-xs" required></textarea>
                <button type="submit" class="btn-primary text-xs px-3 py-1.5 rounded-lg">Save attributed note</button>
              </form>
            </div>
            <div class="bg-white rounded-xl border border-[#e5dfea] p-5 lg:col-span-2">
              <h3 class="text-sm font-semibold text-charcoal mb-3">Patient-reported side effects</h3>
              <div class="space-y-2">${p.adverseEffects.length ? p.adverseEffects.map((a) => aeCard({ ...a, reviewedBy: '', reviewedAt: '' }, false)).join('') : '<p class="text-xs text-[#6b5a4e]">None reported.</p>'}</div>
            </div>
          </div>
        `}
      `;
    }

    function renderSafetyAlertsView(openAlerts, doctor) {
      const allDoctorAlerts = state.safetyAlerts.filter((a) => a.assignedDoctorId === doctor.id);
      return `
        <div class="mb-4">
          <h1 class="text-xl font-bold text-charcoal">Clinical Safety & Escalation</h1>
          <p class="text-sm text-[#6b5a4e] mt-1">Clinician-supervised escalation workflow. Concerning responses never trigger automated discharge or WhatsApp clinical alerts.</p>
        </div>
        <div class="space-y-4">
          ${allDoctorAlerts.map((al) => {
            const p = getPatientById(al.patientId);
            const isClosed = al.status === 'ACTION_RECORDED';
            return `
              <div class="bg-white rounded-xl border ${isClosed ? 'border-[#e5dfea]' : 'border-alert-border'} p-5">
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div class="flex items-center gap-2">
                      <span class="text-xs font-bold px-2 py-0.5 rounded-full ${isClosed ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-alert-red text-white'}">${escapeHtml(al.status)}</span>
                      <span class="text-xs font-semibold text-charcoal">${escapeHtml(al.severity)}</span>
                      <span class="text-xs text-[#6b5a4e] tabular-nums">${escapeHtml(al.createdAt)}</span>
                    </div>
                    <h2 class="text-base font-semibold text-charcoal mt-2">${escapeHtml(p?.name || 'Unknown')} <span class="text-xs font-normal text-[#6b5a4e] tabular-nums">${escapeHtml(p?.publicId || '')}</span></h2>
                    <p class="text-sm text-[#5a4a3f] mt-1">${escapeHtml(al.trigger)}</p>
                  </div>
                  ${!isClosed ? `<button data-action="open-safety-action" data-id="${al.id}" class="btn-primary text-xs px-3.5 py-2 rounded-lg">Acknowledge & record action</button>` : ''}
                </div>
                ${al.actions.length > 0 ? `
                  <div class="mt-4 pt-3 border-t border-[#efe9f3] space-y-2">
                    ${al.actions.map((act) => `
                      <div class="text-xs bg-[#faf7f1] p-3 rounded-lg">
                        <div class="font-semibold text-charcoal">${escapeHtml(act.by)} • ${escapeHtml(act.at)}</div>
                        <div class="text-[#5a4a3f] mt-1">${escapeHtml(act.note)}</div>
                      </div>
                    `).join('')}
                  </div>
                ` : ''}
              </div>
            `;
          }).join('') || `<div class="bg-white rounded-xl border border-[#e5dfea] p-8 text-center text-sm text-[#6b5a4e]">No safety alerts recorded.</div>`}
        </div>
      `;
    }

    function renderPostponementsView(doctor) {
      const list = state.postponements.filter((pr) => {
        const p = getPatientById(pr.patientId);
        return p && p.assignedDoctorId === doctor.id;
      });
      return `
        <h1 class="text-xl font-bold text-charcoal mb-1">Appointment Postponement Queue</h1>
        <p class="text-sm text-[#6b5a4e] mb-4">Patients cannot directly alter scheduled treatments. All requests preserve the original appointment history.</p>
        <div class="bg-white rounded-xl border border-[#e5dfea] divide-y divide-[#efe9f3]">
          ${list.map((pr) => {
            const p = getPatientById(pr.patientId);
            return `
              <div class="p-5 flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div class="flex items-center gap-2">
                    <span class="font-semibold text-sm text-charcoal">${escapeHtml(p?.name)}</span>
                    <span class="text-xs font-medium px-2 py-0.5 rounded-full ${pr.status === 'PENDING' ? 'bg-softblue/40 text-charcoal' : pr.status === 'APPROVED' ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-[#F3ECEB] text-[#8E271E]'}">${escapeHtml(pr.status)}</span>
                  </div>
                  <div class="text-xs text-[#6b5a4e] mt-1 tabular-nums">Session #${pr.sessionNum} • Original: ${escapeHtml(pr.originalDate)} • Preferred: ${escapeHtml(pr.preferredDate || 'Flexible')}</div>
                  <div class="text-sm text-charcoal mt-1.5">${escapeHtml(pr.reason)}</div>
                  ${pr.reviewNote ? `<div class="text-xs text-[#6b5a4e] mt-1">Decision note: ${escapeHtml(pr.reviewNote)} (${escapeHtml(pr.reviewedBy)})</div>` : ''}
                </div>
                ${pr.status === 'PENDING' ? `
                  <div class="flex gap-2">
                    <button data-action="decide-postponement" data-id="${pr.id}" data-decision="APPROVED" class="btn-primary text-xs px-3 py-1.5 rounded-lg">Approve</button>
                    <button data-action="decide-postponement" data-id="${pr.id}" data-decision="REJECTED" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Reject</button>
                  </div>
                ` : ''}
              </div>
            `;
          }).join('') || `<div class="p-8 text-center text-sm text-[#6b5a4e]">No postponement requests.</div>`}
        </div>
      `;
    }

    function renderRatingScaleBuilderView() {
      const sc = state.ratingScales.find((x) => x.id === state.selectedScaleId) || state.ratingScales[0];
      return `
        <div class="flex flex-wrap items-start justify-between gap-3 mb-5">
          <div>
            <h1 class="text-xl font-bold text-charcoal">Rating Scales & Executable Scoring Engine</h1>
            <p class="text-sm text-[#6b5a4e] mt-1">Configure validated clinical instruments and define scoring logic as live executable JavaScript code. Copyrighted items are never pre-populated without license verification.</p>
          </div>
          <button data-action="open-new-scale-modal" class="btn-primary text-xs font-medium px-4 py-2 rounded-lg">+ New rating scale</button>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div class="lg:col-span-4 space-y-2.5">
            ${state.ratingScales.map((s) => `
              <button data-action="select-scale" data-id="${s.id}" class="w-full text-left p-4 rounded-xl border transition-colors ${s.id === sc.id ? 'bg-[#f4eff8] border-teal-deep' : 'bg-white border-[#e5dfea] hover:border-teal-deep/60'}">
                <div class="text-sm font-semibold text-charcoal">${escapeHtml(s.name)}</div>
                <div class="text-xs text-[#6b5a4e] mt-1">${escapeHtml(s.code)} • v${escapeHtml(s.version)} • Ages ${s.minAge}–${s.maxAge}</div>
                <div class="text-[11px] text-teal-deep mt-1">${escapeHtml(s.licenseStatus)}</div>
              </button>
            `).join('')}
          </div>

          <div class="lg:col-span-8 bg-white rounded-xl border border-[#e5dfea] p-5 space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#efe9f3] pb-3">
              <div>
                <h2 class="text-base font-semibold text-charcoal">${escapeHtml(sc.name)}</h2>
                <p class="text-xs text-[#6b5a4e] mt-0.5">${escapeHtml(sc.description)}</p>
              </div>
              <span class="text-xs font-medium px-2.5 py-1 rounded-full bg-cream border border-[#e5dfea] tabular-nums">Max Score: ${sc.maxScore}</span>
            </div>

            <div>
              <label class="block text-xs font-semibold text-charcoal mb-1">Executable Scoring Code (JavaScript)</label>
              <p class="text-[11px] text-[#6b5a4e] mb-2">Receives <code>responses</code> object and must return <code>{ totalScore, maxScore, severityLabel, alertTriggered }</code>.</p>
              <textarea id="scale-code-editor" rows="10" spellcheck="false" class="w-full font-mono text-xs bg-[#faf7f1] border border-[#d8cfe0] rounded-lg p-3 leading-relaxed text-charcoal">${escapeHtml(sc.scoringCode)}</textarea>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-[#efe9f3]">
              <div>
                <label class="block text-xs font-semibold text-charcoal mb-1">Sample Responses JSON (Test Input)</label>
                <textarea id="scale-test-input" rows="5" spellcheck="false" class="w-full font-mono text-xs bg-[#faf7f1] border border-[#d8cfe0] rounded-lg p-3 text-charcoal">${escapeHtml(state.scaleTestInput)}</textarea>
              </div>
              <div class="flex flex-col justify-between">
                <div>
                  <div class="text-xs font-semibold text-charcoal mb-1">Execution Output</div>
                  ${state.scaleTestResult ? (state.scaleTestResult.error ? `
                    <div class="p-3 rounded-lg bg-alert-bg border border-alert-border text-xs text-alert-red font-mono">${escapeHtml(state.scaleTestResult.error)}</div>
                  ` : `
                    <div class="p-3 rounded-lg bg-[#f4eff8] border border-[#ddd4e6] text-xs space-y-1">
                      <div><strong>Total Score:</strong> <span class="tabular-nums font-bold text-sm">${state.scaleTestResult.totalScore} / ${state.scaleTestResult.maxScore}</span></div>
                      <div><strong>Severity:</strong> ${escapeHtml(state.scaleTestResult.severityLabel)}</div>
                      <div><strong>Safety Alert:</strong> <span class="${state.scaleTestResult.alertTriggered ? 'text-alert-red font-bold' : 'text-[#3F6344] font-medium'}">${state.scaleTestResult.alertTriggered ? 'TRIGGERED (High Priority)' : 'No alert triggered'}</span></div>
                    </div>
                  `) : `<div class="p-3 rounded-lg bg-cream text-xs text-[#6b5a4e]">Click "Run scoring code" to execute live validation.</div>`}
                </div>
                <div class="flex flex-wrap gap-2 mt-3">
                  <button data-action="run-scale-code" data-id="${sc.id}" class="btn-primary text-xs px-4 py-2 rounded-lg">Run scoring code</button>
                  <button data-action="save-scale-code" data-id="${sc.id}" class="btn-secondary text-xs px-4 py-2 rounded-lg">Save code changes</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    function aeCard(r, showPatient) {
      const urgent = /^severe/i.test(r.severity);
      return `
        <div class="p-4 rounded-xl border ${!r.reviewed && urgent ? 'border-alert-border bg-alert-bg' : 'border-[#e5dfea] bg-white'} text-xs">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0">
              ${showPatient ? `<div class="text-sm font-semibold text-charcoal">${escapeHtml(r.patientName)} <span class="text-xs font-normal text-[#6b5a4e] tabular-nums">${escapeHtml(r.publicId)}</span></div>` : ''}
              <div class="font-semibold text-charcoal ${showPatient ? 'mt-1' : ''}">${escapeHtml(r.category)} • <span class="${urgent ? 'text-alert-red' : ''}">${escapeHtml(r.severity)}</span> <span class="font-normal text-[#6b5a4e]">• reported ${escapeHtml(r.date)}</span></div>
              <div class="text-[#5a4a3f] mt-1">${escapeHtml(r.description)}</div>
              ${r.reviewed ? `<div class="mt-2 p-2 rounded-lg bg-[#EEF3EC] text-[#3F6344]"><strong>${escapeHtml(r.status)}</strong>${r.reviewedBy ? ` by ${escapeHtml(r.reviewedBy)}` : ''}${r.reviewedAt ? ` (${escapeHtml(r.reviewedAt)})` : ''}<div class="mt-0.5 text-charcoal">${escapeHtml(r.doctorNote)}</div></div>` : ''}
            </div>
            <button data-action="open-ae-review" data-id="${escapeHtml(r.id)}" class="${r.reviewed ? 'btn-secondary' : 'btn-primary'} text-xs px-3 py-1.5 rounded-lg shrink-0">${r.reviewed ? 'Update review' : 'Review'}</button>
          </div>
        </div>`;
    }

    function renderBookingsView() {
      const list = state.bookingFilter === 'PENDING' ? state.bookingRequests.filter((b) => b.status === 'PENDING') : state.bookingRequests;
      const badge = (st) => st === 'PENDING' ? 'bg-softblue/40 text-charcoal' : st === 'CONFIRMED' ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-[#F3ECEB] text-[#8E271E]';
      return `
        <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <h1 class="text-xl font-bold text-charcoal">Website Booking Requests</h1>
            <p class="text-sm text-[#6b5a4e] mt-1">Requests from the "Book now" button on the clinic website. Confirming registers the person as your patient and books session #1 at the requested time.</p>
          </div>
          <div class="inline-flex rounded-lg border border-[#d8cfe0] p-0.5 bg-white">
            <button data-action="booking-filter" data-filter="PENDING" class="px-3 py-1.5 rounded-md text-xs font-medium ${state.bookingFilter === 'PENDING' ? 'bg-teal-deep text-white' : 'text-[#5a4a3f]'}">Waiting</button>
            <button data-action="booking-filter" data-filter="ALL" class="px-3 py-1.5 rounded-md text-xs font-medium ${state.bookingFilter === 'ALL' ? 'bg-teal-deep text-white' : 'text-[#5a4a3f]'}">All</button>
          </div>
        </div>
        <div class="space-y-3">
          ${list.map((b) => `
            <div class="bg-white rounded-xl border border-[#e5dfea] p-4 text-xs">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-sm font-semibold text-charcoal">${escapeHtml(b.name)}</span>
                    <span class="text-[#6b5a4e]">${b.age !== null ? `${b.age}y` : ''}</span>
                    <span class="px-2 py-0.5 rounded-full font-semibold ${badge(b.status)}">${escapeHtml(b.status)}</span>
                    <span class="text-[#6b5a4e] tabular-nums">${escapeHtml(b.reference)}</span>
                  </div>
                  <div class="mt-1 text-teal-deep font-medium">${escapeHtml(b.serviceLabel)} • <span class="tabular-nums">${escapeHtml(b.when)}</span></div>
                  <div class="mt-1 text-[#5a4a3f] tabular-nums">Phone ${escapeHtml(b.phone)}${b.whatsapp && b.whatsapp !== b.phone ? ` • WhatsApp ${escapeHtml(b.whatsapp)}` : ''}${b.email ? ` • ${escapeHtml(b.email)}` : ''} • WhatsApp consent: ${b.whatsappConsent ? 'yes' : 'no'}</div>
                  ${b.notes ? `<div class="mt-1.5 p-2 rounded-lg bg-cream text-charcoal">${escapeHtml(b.notes)}</div>` : ''}
                  ${b.possibleExisting.length && b.status === 'PENDING' ? `<div class="mt-1.5 text-[#8A5A12] font-medium">Possible existing patient (same DOB and phone): ${b.possibleExisting.map(escapeHtml).join(', ')}. Check before confirming to avoid a duplicate record.</div>` : ''}
                  ${b.status !== 'PENDING' ? `<div class="mt-1.5 text-[#6b5a4e]">${escapeHtml(b.status === 'CONFIRMED' ? `Confirmed${b.linkedPatient ? ` as ${b.linkedPatient}` : ''}` : `Declined: ${b.handledNote}`)}${b.handledBy ? ` • ${escapeHtml(b.handledBy)}` : ''}${b.handledAt ? ` • ${escapeHtml(b.handledAt)}` : ''}</div>` : ''}
                  <div class="mt-1 text-[11px] text-[#a39183]">Submitted ${escapeHtml(b.submitted)}</div>
                </div>
                ${b.status === 'PENDING' ? `
                  <div class="flex gap-2 shrink-0">
                    <button data-action="open-booking-confirm" data-id="${escapeHtml(b.id)}" class="btn-primary text-xs px-3 py-1.5 rounded-lg">Confirm</button>
                    <button data-action="open-booking-decline" data-id="${escapeHtml(b.id)}" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Decline</button>
                  </div>` : ''}
              </div>
            </div>`).join('') || `<div class="bg-white rounded-xl border border-[#e5dfea] p-8 text-center text-sm text-[#6b5a4e]">${state.bookingFilter === 'PENDING' ? 'No booking requests waiting.' : 'No website booking requests yet.'}</div>`}
        </div>
      `;
    }

    function renderSideEffectsView() {
      const list = state.aeFilter === 'PENDING' ? state.aeReports.filter((r) => !r.reviewed) : state.aeReports;
      return `
        <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <h1 class="text-xl font-bold text-charcoal">Patient Side-effect Reports</h1>
            <p class="text-sm text-[#6b5a4e] mt-1">Reports your patients submit from their portal. Your review note is shown to the patient, so write it in plain language.</p>
          </div>
          <div class="inline-flex rounded-lg border border-[#d8cfe0] p-0.5 bg-white">
            <button data-action="ae-filter" data-filter="PENDING" class="px-3 py-1.5 rounded-md text-xs font-medium ${state.aeFilter === 'PENDING' ? 'bg-teal-deep text-white' : 'text-[#5a4a3f]'}">Needs review</button>
            <button data-action="ae-filter" data-filter="ALL" class="px-3 py-1.5 rounded-md text-xs font-medium ${state.aeFilter === 'ALL' ? 'bg-teal-deep text-white' : 'text-[#5a4a3f]'}">All</button>
          </div>
        </div>
        <div class="space-y-3">
          ${list.map((r) => aeCard(r, true)).join('') || `<div class="bg-white rounded-xl border border-[#e5dfea] p-8 text-center text-sm text-[#6b5a4e]">${state.aeFilter === 'PENDING' ? 'No reports waiting for review.' : 'No side-effect reports yet.'}</div>`}
        </div>
      `;
    }

    // ---------------------------------------------------------------------
    // Admin → Booking Slots (online booking hours for the website widget)
    // ---------------------------------------------------------------------
    const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const bsClone = (v) => JSON.parse(JSON.stringify(v));
    const bsDirty = () => state.bookingAdmin && JSON.stringify(state.bookingDraft) !== JSON.stringify(state.bookingAdmin.settings);
    const bsMinutes = (t) => Number(String(t).slice(0, 2)) * 60 + Number(String(t).slice(3, 5));

    function bsSlotCount(ranges, slotMinutes) {
      return ranges.reduce((n, r) => n + Math.max(0, Math.floor((bsMinutes(r.close) - bsMinutes(r.open)) / (slotMinutes || 30))), 0);
    }

    function bsProblems(d) {
      const out = [];
      d.weeklyHours.forEach((ranges, day) => {
        ranges.forEach((r) => {
          if (!/^\d{2}:\d{2}$/.test(r.open) || !/^\d{2}:\d{2}$/.test(r.close)) out.push(`${WEEKDAYS[day]}: enter both times`);
          else if (bsMinutes(r.open) >= bsMinutes(r.close)) out.push(`${WEEKDAYS[day]}: closing time must be after opening time`);
        });
        const s = [...ranges].sort((a, b) => bsMinutes(a.open) - bsMinutes(b.open));
        for (let i = 1; i < s.length; i++) if (bsMinutes(s[i].open) < bsMinutes(s[i - 1].close)) out.push(`${WEEKDAYS[day]}: opening periods overlap`);
      });
      if (!d.enabledServices.length) out.push('Offer at least one service');
      if (!d.weeklyHours.some((r) => r.length)) out.push('Open at least one day, or switch online booking off instead');
      return [...new Set(out)];
    }

    function renderBookingSettingsView() {
      const A = state.bookingAdmin;
      if (!A) return `<div class="text-sm text-[#6b5a4e]">Loading booking settings…</div>`;
      const d = state.bookingDraft;
      const dirty = bsDirty();
      const problems = bsProblems(d);
      const today = new Date().toISOString().slice(0, 10);
      const card = 'bg-white rounded-xl border border-[#e5dfea] p-5 mb-4';
      const num = (key, label, min, max, hint) => `
        <label class="block">
          <span class="block text-xs font-medium text-charcoal mb-1">${label}</span>
          <input type="number" data-bs="num" data-key="${key}" min="${min}" max="${max}" value="${escapeHtml(String(d[key]))}" class="${INPUT} tabular-nums" />
          <span class="block text-[11px] text-[#8a7a6e] mt-1">${hint}</span>
        </label>`;
      const weekly = d.weeklyHours.map((ranges, day) => `
        <div class="flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-4 py-3 ${day ? 'border-t border-[#f0eaf3]' : ''}">
          <label class="flex items-center gap-2 w-36 shrink-0 pt-1.5 text-sm font-medium text-charcoal">
            <input type="checkbox" data-bs="dayopen" data-day="${day}" ${ranges.length ? 'checked' : ''} class="w-4 h-4" />
            ${WEEKDAYS[day]}
          </label>
          <div class="flex-1 space-y-2">
            ${ranges.length ? ranges.map((r, i) => `
              <div class="flex flex-wrap items-center gap-2">
                <input type="time" step="300" data-bs="time" data-day="${day}" data-idx="${i}" data-field="open" value="${escapeHtml(r.open)}" class="border border-[#d8cfe0] rounded-lg px-2 py-1.5 text-sm tabular-nums" aria-label="${WEEKDAYS[day]} period ${i + 1} opens" />
                <span class="text-xs text-[#8a7a6e]">to</span>
                <input type="time" step="300" data-bs="time" data-day="${day}" data-idx="${i}" data-field="close" value="${escapeHtml(r.close)}" class="border border-[#d8cfe0] rounded-lg px-2 py-1.5 text-sm tabular-nums" aria-label="${WEEKDAYS[day]} period ${i + 1} closes" />
                ${ranges.length > 1 ? `<button type="button" data-action="bs-remove-range" data-day="${day}" data-idx="${i}" class="text-xs text-alert-red px-2 py-1 rounded hover:bg-red-50">Remove</button>` : ''}
              </div>`).join('') + `
              <div class="flex flex-wrap items-center gap-3">
                ${ranges.length < 4 ? `<button type="button" data-action="bs-add-range" data-day="${day}" class="text-xs text-teal-deep font-medium hover:underline">+ Add another period (e.g. after lunch)</button>` : ''}
                <span class="text-[11px] text-[#8a7a6e] tabular-nums" data-bs-count="${day}">${bsSlotCount(ranges, d.slotMinutes)} slots</span>
              </div>`
            : `<div class="text-sm text-[#8a7a6e] pt-1.5">Closed</div>`}
          </div>
        </div>`).join('');
      const closed = d.closedDates.length ? d.closedDates.map((c) => `
        <div class="flex items-center justify-between gap-3 text-sm py-2 border-t border-[#f0eaf3] first:border-0">
          <span><span class="font-medium tabular-nums">${escapeHtml(c.date)}</span>${c.date < today ? ' <span class="text-[11px] text-[#8a7a6e]">(past)</span>' : ''}${c.reason ? ` <span class="text-[#6b5a4e]">· ${escapeHtml(c.reason)}</span>` : ''}</span>
          <button type="button" data-action="bs-remove-closed" data-date="${escapeHtml(c.date)}" class="text-xs text-alert-red px-2 py-1 rounded hover:bg-red-50">Remove</button>
        </div>`).join('') : `<p class="text-sm text-[#8a7a6e]">No closed dates.</p>`;
      const preview = state.bookingPreview ? `
        <div class="grid grid-cols-1 sm:grid-cols-7 gap-2 mt-3">
          ${state.bookingPreview.map((day) => {
            const dt = new Date(day.date + 'T12:00:00Z');
            return `<div class="rounded-lg border border-[#efe9f3] p-2 text-xs">
              <div class="font-semibold text-charcoal">${dt.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}</div>
              ${day.closedReason !== undefined && !day.slots.length ? `<div class="text-[#8a7a6e] mt-1">Closed${day.closedReason ? `: ${escapeHtml(day.closedReason)}` : ''}</div>` : ''}
              ${!day.slots.length && day.closedReason === undefined ? `<div class="text-[#8a7a6e] mt-1">Closed</div>` : ''}
              <div class="flex flex-wrap gap-1 mt-1">${day.slots.map((s) => `<span class="px-1.5 py-0.5 rounded tabular-nums ${s.available ? 'bg-[#f3eef7] text-charcoal' : 'bg-gray-100 text-gray-400 line-through'}" title="${s.available ? 'Free' : 'Booked or too soon'}">${escapeHtml(s.label)}</span>`).join('')}</div>
            </div>`;
          }).join('')}
        </div>
        <p class="text-[11px] text-[#8a7a6e] mt-2">Crossed-out times are already booked, or too soon for the minimum notice.</p>` : '';
      return `
        <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <h1 class="text-xl font-bold text-charcoal">Online Booking Slots</h1>
            <p class="text-sm text-[#6b5a4e] mt-1">Controls which times patients can request with the website's "Book now" button. Times are clinic time (${escapeHtml(A.timezone)}). Changes apply on the website within about 15 seconds.</p>
            <p class="text-xs text-[#8a7a6e] mt-1">${A.updatedAt ? `Last saved ${escapeHtml(fmtDateTime(A.updatedAt))} by ${escapeHtml(A.updatedBy || 'admin')}` : 'Using the starting values from the server configuration. Nothing saved yet.'}</p>
          </div>
          <div class="flex flex-wrap gap-2">
            <button type="button" data-action="bs-preview" class="btn-secondary text-xs px-3 py-2 rounded-lg">Preview this week</button>
            <button type="button" data-action="bs-reset" class="btn-secondary text-xs px-3 py-2 rounded-lg" ${dirty ? '' : 'disabled'}>Discard changes</button>
            <button type="button" data-action="bs-save" class="btn-primary text-xs px-4 py-2 rounded-lg" ${dirty && !problems.length ? '' : 'disabled'}>Save changes</button>
          </div>
        </div>
        ${dirty ? `<div class="mb-4 text-xs rounded-lg px-3 py-2 bg-[#fff7e6] border border-[#f3d9a4] text-[#7a5a12]">You have unsaved changes.</div>` : ''}
        ${problems.length ? `<div class="mb-4 text-xs rounded-lg px-3 py-2 bg-red-50 border border-red-200 text-alert-red" role="alert">${problems.map(escapeHtml).join('<br>')}</div>` : ''}
        ${A.pendingOutsideHours.length ? `<div class="mb-4 text-xs rounded-lg px-3 py-2 bg-[#fff7e6] border border-[#f3d9a4] text-[#7a5a12]">
          ${A.pendingOutsideHours.length} waiting request${A.pendingOutsideHours.length > 1 ? 's are' : ' is'} for a time that is no longer open:
          ${A.pendingOutsideHours.map((p) => `${escapeHtml(p.reference)} (${escapeHtml(p.name)}, ${escapeHtml(fmtDateTime(p.at))})`).join('; ')}.
          A doctor can still confirm with a new time or decline them in Website Bookings.</div>` : ''}

        <div class="${card} flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 class="text-sm font-semibold text-charcoal">Online booking</h2>
            <p class="text-xs text-[#6b5a4e] mt-0.5">${d.onlineBookingEnabled ? 'On: patients can request free slots from the website.' : 'Paused: the website shows "please call the clinic" and accepts no requests.'}</p>
          </div>
          <label class="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" data-bs="enabled" ${d.onlineBookingEnabled ? 'checked' : ''} class="w-4 h-4" /> Accept online bookings
          </label>
        </div>

        <div class="${card}">
          <h2 class="text-sm font-semibold text-charcoal">Weekly hours</h2>
          <p class="text-xs text-[#6b5a4e] mt-0.5 mb-2">Slots start at the opening time and must finish by the closing time. Add a second period for a lunch break.</p>
          ${weekly}
        </div>

        <div class="${card}">
          <h2 class="text-sm font-semibold text-charcoal mb-3">Slot rules</h2>
          <div class="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            ${num('slotMinutes', 'Slot length (minutes)', 10, 240, 'A Deep TMS session plus changeover is usually 30.')}
            ${num('slotCapacity', 'Patients per slot', 1, 20, 'How many people can book the same time (e.g. number of chairs).')}
            ${num('minNoticeHours', 'Minimum notice (hours)', 0, 336, 'Patients can\'t book a slot sooner than this.')}
            ${num('horizonDays', 'Book up to (days ahead)', 1, 180, 'How far into the future slots are shown.')}
          </div>
        </div>

        <div class="grid lg:grid-cols-2 gap-4">
          <div class="${card}">
            <h2 class="text-sm font-semibold text-charcoal">Closed dates</h2>
            <p class="text-xs text-[#6b5a4e] mt-0.5 mb-3">Holidays, leave or training days. No slots are offered on these dates.</p>
            <div class="flex flex-wrap gap-2 mb-3">
              <input id="bs-closed-date" type="date" min="${today}" class="border border-[#d8cfe0] rounded-lg px-2 py-1.5 text-sm" aria-label="Closed date" />
              <input id="bs-closed-reason" type="text" maxlength="120" placeholder="Reason (optional), e.g. Dashain" class="flex-1 min-w-[160px] border border-[#d8cfe0] rounded-lg px-3 py-1.5 text-sm" aria-label="Reason" />
              <button type="button" data-action="bs-add-closed" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Add</button>
            </div>
            ${closed}
          </div>
          <div class="${card}">
            <h2 class="text-sm font-semibold text-charcoal">Services offered online</h2>
            <p class="text-xs text-[#6b5a4e] mt-0.5 mb-3">Untick a service to hide it from the booking window.</p>
            ${A.services.map((s) => `
              <label class="flex items-center gap-2 text-sm py-1.5">
                <input type="checkbox" data-bs="service" data-id="${escapeHtml(s.id)}" ${d.enabledServices.includes(s.id) ? 'checked' : ''} class="w-4 h-4" /> ${escapeHtml(s.label)}
              </label>`).join('')}
          </div>
        </div>

        <div class="${card}">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-sm font-semibold text-charcoal">What patients will see</h2>
            <button type="button" data-action="bs-defaults" class="text-xs text-[#6b5a4e] hover:underline">Fill in the server's starting values</button>
          </div>
          ${preview || `<p class="text-xs text-[#6b5a4e] mt-1">Press <b>Preview this week</b> to see the next 7 days of slots with your current (unsaved) settings.</p>`}
        </div>`;
    }

    // Field edits update the draft without re-rendering (so typing isn't interrupted).
    function onBookingSettingsInput(e) {
      const el = e.target.closest && e.target.closest('[data-bs]');
      if (!el || !state.bookingDraft) return;
      const d = state.bookingDraft;
      const kind = el.dataset.bs;
      let rerender = false;
      if (kind === 'time') {
        d.weeklyHours[+el.dataset.day][+el.dataset.idx][el.dataset.field] = el.value;
        rerender = e.type === 'change';
      } else if (kind === 'num') {
        const v = parseInt(el.value, 10);
        d[el.dataset.key] = Number.isFinite(v) ? v : 0;
        rerender = e.type === 'change';
      } else if (kind === 'dayopen') {
        const day = +el.dataset.day;
        const nearest = d.weeklyHours.find((r) => r.length);
        d.weeklyHours[day] = el.checked ? bsClone(nearest || [{ open: '09:00', close: '18:00' }]) : [];
        rerender = true;
      } else if (kind === 'enabled') {
        d.onlineBookingEnabled = el.checked; rerender = true;
      } else if (kind === 'service') {
        const id = el.dataset.id;
        d.enabledServices = el.checked ? [...new Set([...d.enabledServices, id])] : d.enabledServices.filter((x) => x !== id);
        const order = state.bookingAdmin.services.map((s) => s.id);
        d.enabledServices.sort((a, b) => order.indexOf(a) - order.indexOf(b));
        rerender = true;
      }
      if (rerender) { state.bookingPreview = null; render(); }
    }
    document.addEventListener('input', onBookingSettingsInput);
    document.addEventListener('change', onBookingSettingsInput);

    async function handleBookingSettingsAction(action, btn) {
      const d = state.bookingDraft;
      if (action === 'bs-add-range') {
        const ranges = d.weeklyHours[+btn.dataset.day];
        const last = ranges[ranges.length - 1];
        const start = last ? Math.min(bsMinutes(last.close) + 60, 22 * 60) : 9 * 60;
        const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        ranges.push({ open: fmt(start), close: fmt(Math.min(start + 120, 23 * 60 + 55)) });
      } else if (action === 'bs-remove-range') {
        d.weeklyHours[+btn.dataset.day].splice(+btn.dataset.idx, 1);
      } else if (action === 'bs-add-closed') {
        const date = document.getElementById('bs-closed-date').value;
        const reason = document.getElementById('bs-closed-reason').value.trim();
        if (!date) { toast('Pick a date to close', 'warn'); return; }
        d.closedDates = [...d.closedDates.filter((c) => c.date !== date), { date, reason }].sort((a, b) => a.date.localeCompare(b.date));
      } else if (action === 'bs-remove-closed') {
        d.closedDates = d.closedDates.filter((c) => c.date !== btn.dataset.date);
      } else if (action === 'bs-reset') {
        state.bookingDraft = bsClone(state.bookingAdmin.settings);
      } else if (action === 'bs-defaults') {
        state.bookingDraft = bsClone({ ...state.bookingAdmin.defaults, closedDates: d.closedDates });
      } else if (action === 'bs-preview') {
        const problems = bsProblems(d);
        if (problems.length) { toast(problems[0], 'warn'); return; }
        await run(async () => {
          const out = await api('/admin/booking-settings/preview', { method: 'POST', body: { settings: d } });
          state.bookingPreview = out.days;
        });
        return;
      } else if (action === 'bs-save') {
        await run(async () => {
          const out = await api('/admin/booking-settings', { method: 'PUT', body: d });
          state.bookingAdmin = out;
          state.bookingDraft = bsClone(out.settings);
          const logs = await api('/admin/audit-logs');
          state.auditLogs = logs.auditLogs.map((l) => ({
            id: l.id, ts: fmtDateTime(l.created_at), actor: l.actor_name, role: l.actor_role, action: l.action, resource: l.resource_id, detail: l.detail
          }));
        }, 'Booking slots saved. The website will show the new times within about 15 seconds.');
        return;
      }
      state.bookingPreview = null;
      render();
    }

    function renderAssignmentsView() {
      const q = state.patientSearch.trim().toLowerCase();
      const rows = state.adminPatients.filter((p) => !q || p.name.toLowerCase().includes(q) || p.publicId.toLowerCase().includes(q));
      const unassigned = state.adminPatients.filter((p) => p.doctors.length === 0).length;
      return `
        <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <h1 class="text-xl font-bold text-charcoal">Doctor–Patient Assignments</h1>
            <p class="text-sm text-[#6b5a4e] mt-1">A doctor can only open the charts of patients assigned to them. The primary doctor receives the patient's safety alerts and side-effect reports.</p>
            ${unassigned ? `<p class="text-xs text-alert-red font-medium mt-1">${unassigned} patient${unassigned > 1 ? 's have' : ' has'} no doctor assigned.</p>` : ''}
          </div>
          <input id="patient-search-input" value="${escapeHtml(state.patientSearch)}" type="search" placeholder="Search name or Patient ID..." class="w-full sm:w-64 bg-white border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm" />
        </div>
        <div class="bg-white rounded-xl border border-[#e5dfea] overflow-x-auto">
          <table class="w-full text-left text-sm min-w-[720px]">
            <thead class="bg-[#faf7f1] border-b border-[#e5dfea] text-xs font-medium text-[#6b5a4e]">
              <tr><th class="px-4 py-3">Patient</th><th class="px-4 py-3">Assigned doctors</th><th class="px-4 py-3">Add a doctor</th></tr>
            </thead>
            <tbody class="divide-y divide-[#efe9f3]">
              ${rows.map((p) => {
                const available = state.doctors.filter((d) => !p.doctors.some((x) => x.doctorId === d.id));
                return `
                <tr class="align-top">
                  <td class="px-4 py-3">
                    <div class="font-semibold text-charcoal">${escapeHtml(p.name)}</div>
                    <div class="text-xs text-[#6b5a4e] tabular-nums">${escapeHtml(p.publicId)} • ${escapeHtml(p.status)}</div>
                  </td>
                  <td class="px-4 py-3">
                    <div class="space-y-1.5">
                      ${p.doctors.map((d) => `
                        <div class="flex flex-wrap items-center gap-2 text-xs">
                          <span class="font-medium text-charcoal">${escapeHtml(d.name)}</span>
                          ${d.isPrimary ? '<span class="px-2 py-0.5 rounded-full bg-[#f4eff8] text-[#5f527a] font-semibold">Primary</span>'
                            : `<button data-action="admin-make-primary" data-patient="${escapeHtml(p.id)}" data-doctor="${escapeHtml(d.doctorId)}" class="text-teal-deep hover:underline">Make primary</button>`}
                          ${p.doctors.length > 1 ? `<button data-action="admin-unassign" data-patient="${escapeHtml(p.id)}" data-doctor="${escapeHtml(d.doctorId)}" class="text-alert-red hover:underline">Remove</button>` : ''}
                        </div>`).join('') || '<span class="text-xs text-alert-red font-medium">No doctor assigned</span>'}
                    </div>
                  </td>
                  <td class="px-4 py-3">
                    ${available.length ? `
                      <div class="flex flex-wrap items-center gap-2">
                        <select id="assign-${escapeHtml(p.id)}" class="border border-[#d8cfe0] rounded-lg px-2 py-1.5 text-xs bg-white">
                          ${available.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}</option>`).join('')}
                        </select>
                        <label class="flex items-center gap-1 text-xs text-[#5a4a3f]"><input type="checkbox" id="assign-primary-${escapeHtml(p.id)}" /> as primary</label>
                        <button data-action="admin-assign" data-patient="${escapeHtml(p.id)}" class="btn-primary text-xs px-3 py-1.5 rounded-lg">Assign</button>
                      </div>` : '<span class="text-xs text-[#6b5a4e]">All doctors assigned</span>'}
                  </td>
                </tr>`;
              }).join('') || '<tr><td colspan="3" class="px-4 py-8 text-center text-sm text-[#6b5a4e]">No patients found.</td></tr>'}
            </tbody>
          </table>
        </div>
      `;
    }

    function renderWhatsAppLogsView() {
      return `
        <h1 class="text-xl font-bold text-charcoal mb-1">WhatsApp Business Template Log</h1>
        <p class="text-sm text-[#6b5a4e] mb-4">All outbound messages use pre-approved templates only. Zero diagnoses, scores, or suicide-risk details are transmitted.</p>
        <div class="bg-white rounded-xl border border-[#e5dfea] overflow-x-auto">
          <table class="w-full text-left text-sm min-w-[620px]">
            <thead class="bg-[#faf7f1] border-b border-[#e5dfea] text-xs font-medium text-[#6b5a4e]">
              <tr><th class="px-4 py-3">Sent</th><th class="px-4 py-3">Patient ID</th><th class="px-4 py-3">Template</th><th class="px-4 py-3">Status</th><th class="px-4 py-3">Message Content (PHI-Free)</th></tr>
            </thead>
            <tbody class="divide-y divide-[#efe9f3]">
              ${state.whatsappLogs.map((w) => `
                <tr>
                  <td class="px-4 py-3 text-xs tabular-nums">${escapeHtml(w.sentAt)}</td>
                  <td class="px-4 py-3 text-xs font-medium tabular-nums">${escapeHtml(w.patientPublicId)}</td>
                  <td class="px-4 py-3 text-xs">${escapeHtml(w.template)}</td>
                  <td class="px-4 py-3"><span class="text-xs font-medium px-2 py-0.5 rounded-full bg-[#EEF3EC] text-[#3F6344]">${escapeHtml(w.status)}</span></td>
                  <td class="px-4 py-3 text-xs text-[#5a4a3f]">${escapeHtml(w.bodyPreview)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    // =========================================================================
    // PATIENT PORTAL (MOBILE-FIRST)
    // =========================================================================
    function renderPatientPortal() {
      const p = getPatientById(state.currentUser.id);
      if (!p) return renderLoginView();

      // Instant Revocation Check
      if (!p.portalEnabled) {
        return `
          <div class="min-h-screen bg-cream flex flex-col">
            <header class="px-5 py-4 bg-white border-b border-[#e5dfea] flex items-center justify-between">
              <div class="flex items-center gap-2.5">${brandMark(26)}<span class="font-semibold text-sm">My Care Portal</span></div>
              <button data-action="logout" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Back to launcher</button>
            </header>
            <main class="flex-1 flex items-center justify-center p-4">
              <div class="bg-white rounded-2xl border border-alert-border max-w-md w-full p-6 text-center shadow-sm">
                <div class="w-12 h-12 rounded-full bg-alert-bg text-alert-red flex items-center justify-center mx-auto">
                  <i data-lucide="lock" class="w-6 h-6"></i>
                </div>
                <h1 class="text-xl font-bold text-charcoal mt-4">Portal access paused</h1>
                <p class="text-sm text-[#6b5a4e] mt-2 leading-relaxed">
                  Your clinic has temporarily disabled online portal access (HTTP 403 — session revoked). Your clinical records are preserved and your care is not terminated.
                </p>
                <div class="mt-4 text-xs text-[#6b5a4e] bg-cream rounded-lg p-3">
                  Patient ID: <span class="font-semibold tabular-nums">${escapeHtml(p.publicId)}</span><br/>
                  Contact the clinic reception to restore portal access.
                </div>
                <button data-action="logout" class="btn-primary w-full mt-5 py-2.5 rounded-lg text-xs font-medium">Sign out</button>
              </div>
            </main>
          </div>
        `;
      }

      const doctor = getDoctorById(p.assignedDoctorId);
      const completed = getCompletedSessionsCount(p);
      const remaining = Math.max(0, p.plannedSessions - completed);
      const pct = Math.min(100, Math.round((completed / p.plannedSessions) * 100));

      return `
        <div class="min-h-screen bg-cream flex flex-col">
          <header class="frosted-header px-4 py-3 sticky top-0 z-20 flex items-center justify-between">
            <div class="flex items-center gap-2.5">
              ${brandMark(26)}
              <div>
                <div class="text-sm font-semibold text-charcoal leading-tight">My Care Portal</div>
                <div class="text-xs text-[#6b5a4e] tabular-nums">${escapeHtml(p.publicId)}</div>
              </div>
            </div>
            <div class="flex items-center gap-2">
              
              <button data-action="logout" class="text-xs text-[#6b5a4e] hover:text-charcoal px-2 py-1">Sign out</button>
            </div>
          </header>

          <main class="flex-1 w-full max-w-2xl mx-auto p-4 space-y-4">
            <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
              <div class="flex items-start justify-between gap-3">
                <div>
                  <h1 class="text-lg font-bold text-charcoal">${escapeHtml(p.name)}</h1>
                  <div class="text-xs text-[#6b5a4e] mt-0.5">Assigned doctor: <span class="font-medium text-charcoal">${escapeHtml(doctor?.name)}</span></div>
                </div>
                <span class="text-xs font-medium px-2.5 py-1 rounded-full bg-[#EEF3EC] text-[#3F6344]">${escapeHtml(p.status)}</span>
              </div>
              <div class="mt-4">
                <div class="flex items-center justify-between text-xs mb-1.5">
                  <span class="text-[#6b5a4e]">Treatment progress</span>
                  <span class="font-semibold text-charcoal tabular-nums">${completed} completed • ${remaining} remaining</span>
                </div>
                <div class="w-full h-2.5 bg-[#efe9f3] rounded-full overflow-hidden">
                  <div class="h-full bg-teal-deep rounded-full transition-all" style="width:${pct}%"></div>
                </div>
              </div>
            </div>

            <div class="grid grid-cols-4 gap-1 bg-white p-1 rounded-xl border border-[#e5dfea]">
              ${[
                { id: 'overview', label: 'Home' },
                { id: 'sessions', label: 'Sessions' },
                { id: 'assessments', label: 'Check-in' },
                { id: 'report', label: 'Report' }
              ].map((t) => `
                <button data-action="patient-tab" data-tab="${t.id}" class="py-2 text-xs font-medium rounded-lg transition-colors ${state.patientTab === t.id ? 'bg-teal-deep text-white' : 'text-[#6b5a4e] hover:bg-cream'}">${t.label}</button>
              `).join('')}
            </div>

            ${state.patientTab === 'screening' ? renderMyScreeningForm() : state.patientTab === 'overview' ? `
              ${renderMyScreeningHome()}
              <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
                <div class="text-xs font-medium text-[#6b5a4e]">Next scheduled appointment</div>
                <div class="text-xl font-bold text-charcoal mt-1 tabular-nums">${escapeHtml(p.nextAppointment)}</div>
                <div class="text-xs text-[#6b5a4e] mt-1">${escapeHtml(p.frequency)} • ${escapeHtml(p.protocol.split('—')[0].trim())}</div>
                ${p.nextAppointment !== 'TBD' ? `<button data-action="open-postponement-modal" data-id="${p.id}" class="btn-secondary mt-4 w-full sm:w-auto px-4 py-2 rounded-lg text-xs font-medium">Request appointment postponement</button>` : ''}
              </div>
              ${state.myPostponements.length ? `
                <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
                  <h2 class="text-sm font-semibold text-charcoal mb-3">Your reschedule requests</h2>
                  <div class="space-y-2">
                    ${state.myPostponements.map((r) => `
                      <div class="text-xs p-3 rounded-lg bg-cream">
                        <div class="flex justify-between gap-2"><span class="font-medium text-charcoal">${escapeHtml(r.originalDate)} → ${escapeHtml(r.preferredDate || 'Flexible')}</span><span class="font-semibold">${escapeHtml(r.status)}</span></div>
                        ${r.reviewNote ? `<div class="text-[#6b5a4e] mt-1">${escapeHtml(r.reviewNote)}</div>` : ''}
                      </div>`).join('')}
                  </div>
                </div>` : ''}
              <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
                <h2 class="text-sm font-semibold text-charcoal mb-3">Pending actions</h2>
                <div class="space-y-2.5">
                  <button data-action="patient-tab" data-tab="assessments" class="w-full text-left p-3.5 rounded-xl bg-cream hover:bg-[#EEECE4] transition-colors flex items-center justify-between">
                    <div>
                      <div class="text-sm font-medium text-charcoal">Complete follow-up questionnaire</div>
                      <div class="text-xs text-[#6b5a4e] mt-0.5">Includes discomfort check and safety screening trigger test</div>
                    </div>
                    <i data-lucide="chevron-right" class="w-4 h-4 text-[#6b5a4e]"></i>
                  </button>
                  <button data-action="patient-tab" data-tab="report" class="w-full text-left p-3.5 rounded-xl bg-cream hover:bg-[#EEECE4] transition-colors flex items-center justify-between">
                    <div>
                      <div class="text-sm font-medium text-charcoal">Report discomfort or adverse effect</div>
                      <div class="text-xs text-[#6b5a4e] mt-0.5">Share post-session experience with your care team</div>
                    </div>
                    <i data-lucide="chevron-right" class="w-4 h-4 text-[#6b5a4e]"></i>
                  </button>
                </div>
              </div>
              <div class="p-4 rounded-xl bg-[#EBF2F8]/60 border border-[#C6DAEC] text-xs text-[#234867]">
                If you are experiencing an urgent crisis or need immediate support, please contact emergency services or reach your clinic directly rather than waiting for an online message.
              </div>
            ` : state.patientTab === 'sessions' ? `
              <div class="bg-white rounded-2xl border border-[#e5dfea] divide-y divide-[#efe9f3]">
                ${p.sessions.map((s) => `
                  <div class="p-4 flex items-center justify-between gap-3">
                    <div>
                      <div class="text-sm font-semibold text-charcoal tabular-nums">Session #${s.num}</div>
                      <div class="text-xs text-[#6b5a4e] mt-0.5 tabular-nums">${escapeHtml(s.actualDate || s.plannedDate)}</div>
                      ${s.discomfort !== null ? `<div class="text-xs text-[#5a4a3f] mt-1">Discomfort: ${s.discomfort}/10 • Experience: ${s.experience || '—'}/5</div>` : ''}
                    </div>
                    <span class="text-xs font-medium px-2.5 py-0.5 rounded-full ${s.status === 'Completed' ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-[#EBF2F8] text-[#2B5D84]'}">${escapeHtml(s.status)}</span>
                  </div>
                `).join('')}
              </div>
              <p class="text-xs text-[#6b5a4e] px-1">Internal doctor notes and staff-only observations are restricted and never shown in the patient portal.</p>
            ` : state.patientTab === 'assessments' ? `
              <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
                <h2 class="text-base font-semibold text-charcoal">Follow-up check-in</h2>
                <p class="text-xs text-[#6b5a4e] mt-1">Automated scores never replace clinician judgment. Answers go only to your care team, never over WhatsApp.</p>
                <form id="patient-assessment-form" data-patient-id="${p.id}" class="mt-4 space-y-4">
                  <div>
                    <label class="block text-sm font-medium text-charcoal">1. Overall mood score (0 = steady, 10 = severe distress)</label>
                    <input type="range" name="mood" min="0" max="10" value="4" data-echo class="w-full mt-2 accent-[#bd4488]" />
                    <div class="text-xs font-semibold text-teal-deep tabular-nums">4 / 10</div>
                  </div>
                  <div>
                    <label class="block text-sm font-medium text-charcoal">2. Session discomfort rating (0–10)</label>
                    <input type="range" name="discomfort" min="0" max="10" value="2" data-echo class="w-full mt-2 accent-[#bd4488]" />
                    <div class="text-xs font-semibold text-teal-deep tabular-nums">2 / 10</div>
                  </div>
                  <label class="flex items-start gap-2.5 p-3 rounded-lg bg-alert-bg border border-alert-border text-xs text-[#6B2F2A] cursor-pointer">
                    <input type="checkbox" name="triggerSafety" class="mt-0.5 accent-[#B9382C]" />
                    <span><strong>I feel unsafe or have had thoughts of harming myself.</strong> Your doctor is alerted straight away. If you are in immediate danger, call emergency services or the clinic now.</span>
                  </label>
                  <button type="submit" class="btn-primary w-full py-2.5 rounded-lg text-sm font-medium">Submit check-in</button>
                </form>
              </div>
            ` : `
              <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
                <h2 class="text-base font-semibold text-charcoal">Report discomfort or adverse effect</h2>
                <form id="patient-ae-form" data-patient-id="${p.id}" class="mt-4 space-y-3">
                  <div>
                    <label class="block text-xs font-medium text-charcoal">Category</label>
                    <select name="category" class="mt-1 w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm bg-white">
                      <option>Scalp discomfort</option>
                      <option>Mild headache</option>
                      <option>Fatigue / sleep change</option>
                      <option>Other concern</option>
                    </select>
                  </div>
                  <div>
                    <label class="block text-xs font-medium text-charcoal">Severity</label>
                    <select name="severity" class="mt-1 w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm bg-white">
                      <option>Mild</option>
                      <option>Moderate</option>
                      <option>Severe (urgent clinician review)</option>
                    </select>
                  </div>
                  <div>
                    <label class="block text-xs font-medium text-charcoal">Description</label>
                    <textarea name="description" rows="3" required placeholder="Describe what you experienced and when it started..." class="mt-1 w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm"></textarea>
                  </div>
                  <button type="submit" class="btn-primary w-full py-2.5 rounded-lg text-sm font-medium">Send to assigned doctor</button>
                </form>
              </div>
              ${p.adverseEffects.length ? `
                <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
                  <h2 class="text-sm font-semibold text-charcoal mb-3">Your reports</h2>
                  <div class="space-y-2">
                    ${p.adverseEffects.map((a) => `
                      <div class="text-xs p-3 rounded-lg bg-cream">
                        <div class="flex justify-between gap-2"><span class="font-medium text-charcoal">${escapeHtml(a.category)} • ${escapeHtml(a.severity)}</span><span class="text-[#6b5a4e]">${escapeHtml(a.date)}</span></div>
                        <div class="mt-1 font-semibold ${a.reviewed ? 'text-[#3F6344]' : 'text-[#6b5a4e]'}">${escapeHtml(a.reviewed ? a.status : 'Waiting for your doctor to review')}</div>
                        ${a.doctorNote ? `<div class="mt-1 text-charcoal">Note from your doctor: ${escapeHtml(a.doctorNote)}</div>` : ''}
                      </div>`).join('')}
                  </div>
                </div>` : ''}
            `}
          </main>
        </div>
      `;
    }

    // =========================================================================
    // SUPER ADMIN PORTAL
    // =========================================================================
    function renderAdminPortal() {
      const stats = state.adminStats;
      const openAlertsCount = stats.openSafetyAlerts;
      const filteredLogs = state.auditFilter === 'ALL' ? state.auditLogs : state.auditLogs.filter((l) => l.role === state.auditFilter);
      return `
        <div class="min-h-screen flex bg-cream">
          <aside class="hidden lg:flex w-60 bg-white border-r border-[#e5dfea] flex-col">
            <div class="px-5 py-4 border-b border-[#e5dfea] flex items-center gap-2.5">
              ${brandMark(28)}
              <div>
                <div class="text-sm font-semibold text-charcoal">Super Admin</div>
                <div class="text-xs text-[#6b5a4e]">System & Audit</div>
              </div>
            </div>
            <nav class="flex-1 p-3 space-y-1">
              ${[
                { id: 'overview', icon: 'bar-chart-3', label: 'System Stats' },
                { id: 'doctors', icon: 'users', label: 'Doctor Accounts' },
                { id: 'audit', icon: 'scroll-text', label: `Audit Trail (${state.auditLogs.length})` },
                { id: 'assignments', icon: 'link', label: 'Patient Assignments' },
                { id: 'booking', icon: 'calendar-cog', label: 'Booking Slots' },
                { id: 'screening', icon: 'clipboard-list', label: 'Screening Tools' },
                { id: 'whatsapp', icon: 'message-square', label: 'WhatsApp Registry' }
              ].map((t) => `
                <button data-action="admin-tab" data-tab="${t.id}" class="nav-item w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm text-[#5a4a3f] hover:bg-[#F5F3EC] ${state.adminTab === t.id ? 'active' : ''}">
                  <i data-lucide="${t.icon}" class="w-4 h-4"></i><span>${t.label}</span>
                </button>
              `).join('')}
            </nav>
            <div class="p-4 border-t border-[#e5dfea] space-y-2">
              <button data-action="logout" class="btn-secondary w-full py-1.5 rounded-lg text-xs">Sign out</button>
            </div>
          </aside>

          <div class="flex-1 flex flex-col min-w-0">
            <header class="frosted-header h-14 px-4 lg:px-6 flex items-center justify-between gap-2 sticky top-0 z-20">
              <span class="font-semibold text-sm text-charcoal">Super Admin & Audit Console</span>
              <div class="flex gap-1.5 lg:hidden">
                <button data-action="admin-tab" data-tab="assignments" class="btn-secondary text-xs px-2.5 py-1 rounded">Assign</button>
                <button data-action="admin-tab" data-tab="screening" class="btn-secondary text-xs px-2.5 py-1 rounded">Screening</button>
                <button data-action="admin-tab" data-tab="audit" class="btn-secondary text-xs px-2.5 py-1 rounded">Audit</button>
                <button data-action="logout" class="btn-secondary text-xs px-2.5 py-1 rounded">Exit</button>
              </div>
            </header>
            <main class="p-4 lg:p-6 max-w-6xl w-full mx-auto">
              ${state.adminTab === 'screening' ? renderAdminScreening() : state.adminTab === 'overview' ? `
                <div class="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                  <div class="bg-white rounded-xl border border-[#e5dfea] p-4"><div class="text-xs text-[#6b5a4e]">Total patients</div><div class="text-2xl font-bold tabular-nums mt-1">${stats.totalPatients}</div></div>
                  <div class="bg-white rounded-xl border border-[#e5dfea] p-4"><div class="text-xs text-[#6b5a4e]">Active doctors</div><div class="text-2xl font-bold tabular-nums mt-1">${stats.totalDoctors}</div></div>
                  <div class="bg-white rounded-xl border border-[#e5dfea] p-4"><div class="text-xs text-[#6b5a4e]">Open safety alerts</div><div class="text-2xl font-bold tabular-nums mt-1 ${openAlertsCount ? 'text-alert-red' : 'text-teal-deep'}">${openAlertsCount}</div></div>
                  <div class="bg-white rounded-xl border border-[#e5dfea] p-4"><div class="text-xs text-[#6b5a4e]">Audit events</div><div class="text-2xl font-bold tabular-nums mt-1">${stats.auditEvents}</div></div>
                </div>
                <div class="bg-white rounded-xl border border-[#e5dfea] p-5">
                  <h2 class="text-sm font-semibold text-charcoal mb-2">Recent immutable audit events</h2>
                  <p class="text-xs text-[#6b5a4e] mb-4">Note: Super Admin does not view raw clinical notes by default. Every action in the portal is appended here (latest 200 shown).</p>
                  <div class="space-y-2">
                    ${state.auditLogs.slice(0, 6).map((l) => `
                      <div class="text-xs p-3 rounded-lg bg-[#faf7f1] border border-[#efe9f3] flex flex-wrap justify-between gap-2">
                        <div><span class="font-semibold text-charcoal">${escapeHtml(l.action)}</span> • <span>${escapeHtml(l.actor)}</span> (${escapeHtml(l.role)}) — ${escapeHtml(l.detail)}</div>
                        <span class="text-[#6b5a4e] tabular-nums">${escapeHtml(l.ts)}</span>
                      </div>
                    `).join('')}
                  </div>
                </div>
              ` : state.adminTab === 'doctors' ? `
                <div class="flex items-center justify-between mb-4"><h1 class="text-xl font-bold text-charcoal">Doctor & Staff Accounts</h1><button data-action="open-add-doctor" class="btn-primary text-xs px-4 py-2 rounded-lg">+ Add doctor</button></div>
                <div class="bg-white rounded-xl border border-[#e5dfea] overflow-x-auto">
                  <table class="w-full text-left text-sm min-w-[580px]">
                    <thead class="bg-[#faf7f1] border-b border-[#e5dfea] text-xs font-medium text-[#6b5a4e]">
                      <tr><th class="px-4 py-3">Doctor</th><th class="px-4 py-3">Reg. No.</th><th class="px-4 py-3">Role</th><th class="px-4 py-3">MFA</th><th class="px-4 py-3">Assigned Patients</th><th class="px-4 py-3">Status</th></tr>
                    </thead>
                    <tbody class="divide-y divide-[#efe9f3]">
                      ${state.doctors.map((d) => `
                        <tr>
                          <td class="px-4 py-3"><div class="font-semibold text-charcoal">${escapeHtml(d.name)}</div><div class="text-xs text-[#6b5a4e]">${escapeHtml(d.email)}</div></td>
                          <td class="px-4 py-3 text-xs tabular-nums">${escapeHtml(d.regNo)}</td>
                          <td class="px-4 py-3 text-xs">${escapeHtml(d.role)}</td>
                          <td class="px-4 py-3 text-xs"><span class="px-2 py-0.5 rounded-full font-medium ${d.mfaEnabled ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-[#F3ECEB] text-[#8E271E]'}">${d.mfaEnabled ? 'Flagged on (not enforced yet)' : 'Off'}</span></td>
                          <td class="px-4 py-3 text-xs tabular-nums">${d.patientCount}</td>
                          <td class="px-4 py-3 text-xs font-medium text-[#3F6344]">${escapeHtml(d.status)}</td>
                        </tr>
                      `).join('')}
                    </tbody>
                  </table>
                </div>
              ` : state.adminTab === 'audit' ? `
                <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
                  <h1 class="text-xl font-bold text-charcoal">Immutable Audit Trail</h1>
                  <select id="audit-filter-select" class="bg-white border border-[#d8cfe0] rounded-lg px-3 py-1.5 text-sm">
                    <option value="ALL" ${state.auditFilter === 'ALL' ? 'selected' : ''}>All roles</option>
                    <option value="DOCTOR" ${state.auditFilter === 'DOCTOR' ? 'selected' : ''}>Doctor</option>
                    <option value="PATIENT" ${state.auditFilter === 'PATIENT' ? 'selected' : ''}>Patient</option>
                    <option value="SUPER_ADMIN" ${state.auditFilter === 'SUPER_ADMIN' ? 'selected' : ''}>Super Admin</option>
                    <option value="SYSTEM" ${state.auditFilter === 'SYSTEM' ? 'selected' : ''}>System</option>
                  </select>
                </div>
                <div class="bg-white rounded-xl border border-[#e5dfea] overflow-x-auto">
                  <table class="w-full text-left text-xs min-w-[660px]">
                    <thead class="bg-[#faf7f1] border-b border-[#e5dfea] font-medium text-[#6b5a4e]">
                      <tr><th class="px-4 py-3">Timestamp</th><th class="px-4 py-3">Actor</th><th class="px-4 py-3">Action</th><th class="px-4 py-3">Record</th><th class="px-4 py-3">Detail</th></tr>
                    </thead>
                    <tbody class="divide-y divide-[#efe9f3]">
                      ${filteredLogs.map((l) => `
                        <tr>
                          <td class="px-4 py-2.5 tabular-nums whitespace-nowrap">${escapeHtml(l.ts)}</td>
                          <td class="px-4 py-2.5 font-medium">${escapeHtml(l.actor)} <span class="text-[#6b5a4e]">(${escapeHtml(l.role)})</span></td>
                          <td class="px-4 py-2.5 font-semibold text-teal-deep">${escapeHtml(l.action)}</td>
                          <td class="px-4 py-2.5 tabular-nums">${escapeHtml(l.resource)}</td>
                          <td class="px-4 py-2.5 text-[#5a4a3f]">${escapeHtml(l.detail)}</td>
                        </tr>
                      `).join('')}
                    </tbody>
                  </table>
                </div>
              ` : state.adminTab === 'assignments' ? renderAssignmentsView() : state.adminTab === 'booking' ? renderBookingSettingsView() : `
                <div class="flex justify-end mb-3">
                  <button data-action="run-reminders" class="btn-primary text-xs px-4 py-2 rounded-lg">Send due appointment reminders now</button>
                </div>
                ${renderWhatsAppLogsView()}
              `}
            </main>
          </div>
        </div>
      `;
    }

    // =========================================================================
    // CHARTS (Chart.js inside fixed-height containers)
    // =========================================================================
    function renderChartsIfPresent() {
      if (state.currentView !== 'doctor_portal' || state.doctorTab !== 'patient_detail') return;
      const p = getPatientById(state.selectedPatientId);
      if (!p) return;

      const scaleCanvas = document.getElementById('doctor-scale-chart');
      if (scaleCanvas && window.Chart) {
        chartInstances.scale = new Chart(scaleCanvas, {
          type: 'line',
          data: {
            labels: p.assessments.map((a) => a.type),
            datasets: [{
              label: 'Demo Scale Score (lower = improvement)',
              data: p.assessments.map((a) => a.score),
              borderColor: '#bd4488',
              backgroundColor: 'rgba(120, 110, 163, 0.14)',
              fill: true,
              tension: 0.3,
              pointRadius: 5,
              pointBackgroundColor: '#bd4488'
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
              // Scales have different maxima (63, 27, 40...), so do not clip at 63.
              y: { beginAtZero: true, suggestedMax: Math.max(10, ...p.assessments.map((a) => Number(a.maxScore) || 0)), grid: { color: '#efe9f3' } },
              x: { grid: { display: false } }
            },
            plugins: { legend: { display: true, position: 'bottom' } }
          }
        });
      }

      const discCanvas = document.getElementById('doctor-discomfort-chart');
      if (discCanvas && window.Chart) {
        const completedSessions = p.sessions.filter((s) => s.discomfort !== null && s.discomfort !== undefined).slice().reverse();
        chartInstances.discomfort = new Chart(discCanvas, {
          type: 'bar',
          data: {
            labels: completedSessions.map((s) => `S#${s.num}`),
            datasets: [{
              label: 'Discomfort (0–10)',
              data: completedSessions.map((s) => s.discomfort),
              backgroundColor: '#786ea3',
              borderRadius: 6
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
              y: { beginAtZero: true, max: 10, grid: { color: '#efe9f3' } },
              x: { grid: { display: false } }
            },
            plugins: { legend: { display: true, position: 'bottom' } }
          }
        });
      }
    }

    // =========================================================================
    // RENDER & EVENT WIRING
    // =========================================================================
    function render() {
      destroyCharts();
      const app = document.getElementById('app');
      if (state.currentView === 'loading') app.innerHTML = renderLoadingView();
      else if (state.currentView === 'login') app.innerHTML = renderLoginView();
      else if (state.currentView === 'otp_enroll') app.innerHTML = renderOtpFlow();
      else if (state.currentView === 'doctor_portal') app.innerHTML = renderDoctorPortal();
      else if (state.currentView === 'patient_portal') app.innerHTML = renderPatientPortal();
      else if (state.currentView === 'admin_portal') app.innerHTML = renderAdminPortal();
      if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
      }
      renderChartsIfPresent();
      bindDynamicInputs();
    }

    function bindDynamicInputs() {
      const search = document.getElementById('patient-search-input');
      if (search) {
        search.addEventListener('input', (e) => {
          state.patientSearch = e.target.value;
          const pos = e.target.selectionStart;
          render();
          const next = document.getElementById('patient-search-input');
          if (next) { next.focus(); try { next.setSelectionRange(pos, pos); } catch (_) {} }
        });
      }
      const pFilter = document.getElementById('patient-filter-select');
      if (pFilter) pFilter.addEventListener('change', (e) => { state.patientFilter = e.target.value; render(); });
      const aFilter = document.getElementById('audit-filter-select');
      if (aFilter) aFilter.addEventListener('change', (e) => { state.auditFilter = e.target.value; render(); });
      document.querySelectorAll('input[type="range"][data-echo]').forEach((el) => {
        el.addEventListener('input', () => { el.nextElementSibling.textContent = `${el.value} / 10`; });
      });
    }

    function setBusy(form, busy) {
      if (!form) return;
      form.querySelectorAll('button[type="submit"]').forEach((b) => { b.disabled = busy; b.classList.toggle('opacity-60', busy); });
    }

    // ---------------------------------------------------------------------
    // Form submissions (one delegated listener for page and modal forms)
    // ---------------------------------------------------------------------
    document.addEventListener('submit', async (ev) => {
      const form = ev.target;
      if (!(form instanceof HTMLFormElement) || !form.id) return;
      ev.preventDefault();
      setBusy(form, true);
      try {
        await handleFormSubmit(form);
      } finally {
        setBusy(form, false);
      }
    });

    async function handleFormSubmit(form) {
      const f = form.elements;
      if (await handleScreeningForm(form)) return;
      switch (form.id) {
        case 'login-form': {
          try {
            await api('/auth/login', { method: 'POST', body: { loginId: f.loginId.value.trim(), password: f.password.value } });
            const { user } = await api('/auth/me');
            state.loginError = '';
            await enterPortal(user);
          } catch (err) {
            state.loginError = err.message;
          }
          render();
          return;
        }
        case 'otp-send-form': {
          const publicId = f.publicId.value.trim().toUpperCase();
          state.otpFlow.publicId = publicId;
          try {
            const out = await api('/auth/otp/send', { method: 'POST', body: { patientPublicId: publicId } });
            state.otpFlow = { step: 'verify', publicId, error: '', info: out.message };
          } catch (err) {
            state.otpFlow.error = err.message;
          }
          render();
          return;
        }
        case 'otp-verify-form': {
          const fl = state.otpFlow;
          if (f.password.value !== f.password2.value) { fl.error = 'Passwords do not match.'; render(); return; }
          try {
            await api('/auth/otp/verify', { method: 'POST', body: { patientPublicId: fl.publicId, code: f.code.value.trim(), newPassword: f.password.value } });
            await api('/auth/login', { method: 'POST', body: { loginId: fl.publicId, password: f.password.value } });
            const { user } = await api('/auth/me');
            await enterPortal(user);
            toast('Portal activated. Welcome!', 'success');
          } catch (err) {
            fl.error = err.message;
          }
          render();
          return;
        }
        case 'portal-toggle-form': {
          const id = form.dataset.patientId;
          const enabled = form.dataset.enabled === 'true';
          await run(async () => {
            await api(`/patients/${id}/portal-access`, { method: 'POST', body: { enabled, reason: f.reason.value.trim() } });
            closeModal();
            await refreshDoctor(id);
          }, `Portal access turned ${enabled ? 'ON' : 'OFF'}.`, enabled ? 'success' : 'warn');
          return;
        }
        case 'reg-patient-form': {
          const indication = f.indication.value.trim();
          const dxOption = diagnosisOptionFor(indication);
          const age = ageFromDob(f.dob.value);
          if (age === null || age < 0) { toast('Please enter a valid date of birth.', 'warn'); return; }
          const first = localToIso(f.firstAppointment.value);
          if (f.firstAppointment.value && !first) { toast('First appointment must look like 2026-12-24 10:30', 'warn'); return; }
          await run(async () => {
            const out = await api('/patients', {
              method: 'POST',
              body: {
                fullName: f.name.value.trim(),
                dob: f.dob.value,
                gender: f.gender.value || undefined,
                mobile: f.mobile.value.trim(),
                whatsapp: f.whatsapp.value.trim(),
                whatsappConsent: f.whatsappConsent.checked,
                diagnosisLabel: indication,
                diagnosisCode: dxOption ? dxOption.code : f.dxCode.value.trim(),
                protocolPace: f.protocolPace.value,
                firstAppointmentAt: first || undefined
              }
            });
            closeModal();
            await loadDoctorData();
            return out;
          }, (out) => `Registered ${out.patient.patient_public_id} (${out.coil} coil). Give the patient this ID to activate their portal.`);
          return;
        }
        case 'log-session-form': {
          const id = form.dataset.patientId;
          await run(async () => {
            await api(`/patients/${id}/sessions/record`, {
              method: 'POST',
              body: { sessionNumber: Number(f.num.value), discomfort: Number(f.discomfort.value), params: f.params.value.trim(), observations: f.observations.value.trim() }
            });
            closeModal();
            await refreshDoctor(id);
          }, 'Session marked Completed and attributed.');
          return;
        }
        case 'book-session-form': {
          const id = form.dataset.patientId;
          const iso = localToIso(f.plannedAt.value);
          if (!iso) { toast('Date must look like 2026-12-24 10:30', 'warn'); return; }
          await run(async () => {
            const out = await api(`/patients/${id}/sessions`, { method: 'POST', body: { plannedAt: iso } });
            closeModal();
            await refreshDoctor(id);
            return out;
          }, (out) => `Session #${out.sessionNumber} booked.`);
          return;
        }
        case 'amend-dx-form': {
          const id = form.dataset.patientId;
          await run(async () => {
            const out = await api(`/patients/${id}/diagnoses`, { method: 'POST', body: { label: f.label.value.trim(), code: f.code.value.trim(), reason: f.reason.value.trim() } });
            closeModal();
            await refreshDoctor(id);
            return out;
          }, (out) => `Diagnosis v${out.version} saved (${out.coil} coil); previous version preserved.`);
          return;
        }
        case 'safety-action-form': {
          await run(async () => {
            await api(`/safety-alerts/${form.dataset.alertId}/acknowledge`, { method: 'POST', body: { clinicalNotes: f.note.value.trim() } });
            closeModal();
            await loadDoctorData();
          }, 'Safety alert acknowledged and documented.');
          return;
        }
        case 'pat-postpone-form': {
          await run(async () => {
            await api('/me/portal/postponements', { method: 'POST', body: { reason: f.reason.value.trim(), preferredDate: f.preferredDate.value.trim() || undefined } });
            closeModal();
            await loadPatientPortal();
          }, 'Postponement request submitted for doctor approval.');
          return;
        }
        case 'patient-assessment-form': {
          await run(async () => {
            const out = await api('/me/portal/check-ins', {
              method: 'POST',
              body: { mood: Number(f.mood.value), discomfort: Number(f.discomfort.value), distressFlag: f.triggerSafety.checked }
            });
            state.patientTab = 'overview';
            await loadPatientPortal();
            return out;
          }, (out) => out.alertTriggered
            ? 'Your care team has been alerted. If you are in immediate danger, contact emergency services or the clinic now.'
            : 'Check-in submitted. Thank you.', 'success');
          return;
        }
        case 'patient-ae-form': {
          await run(async () => {
            await api('/me/portal/adverse-effects', {
              method: 'POST',
              body: { category: f.category.value, severity: f.severity.value, description: f.description.value.trim() }
            });
            state.patientTab = 'overview';
            await loadPatientPortal();
          }, 'Report sent to your doctor.');
          return;
        }
        case 'add-note-form': {
          const id = form.dataset.patientId;
          await run(async () => {
            await api(`/patients/${id}/notes`, { method: 'POST', body: { text: f.note.value.trim() } });
            await loadPatientDetail(id);
          }, 'Internal clinical note saved and audited.');
          return;
        }
        case 'new-scale-form': {
          await run(async () => {
            const out = await api('/scales', {
              method: 'POST',
              body: { name: f.name.value.trim(), code: f.code.value.trim(), maxScore: Number(f.maxScore.value), licenseStatus: f.licenseStatus.value.trim(), scoringCode: f.scoringCode.value }
            });
            closeModal();
            await loadDoctorData();
            state.selectedScaleId = out.scale.id;
            state.scaleTestResult = null;
            return out;
          }, (out) => `Added rating scale ${out.scale.code}.`);
          return;
        }
        case 'administer-scale-form': {
          const id = form.dataset.patientId;
          const items = f.items.value.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
          if (items.some((n) => Number.isNaN(n))) { toast('Item scores must be numbers separated by commas.', 'warn'); return; }
          await run(async () => {
            const out = await api(`/scales/${f.scaleId.value}/administer/${id}`, {
              method: 'POST',
              body: { responses: { items, distressFlag: f.distressFlag.checked }, clinicalComments: f.notes.value.trim() || undefined, assessmentType: f.assessmentType.value.trim() || 'Interim' }
            });
            closeModal();
            await refreshDoctor(id);
            return out;
          }, (out) => out.scored.alertTriggered
            ? `Score saved (${out.scored.totalScore}/${out.scored.maxScore}) and a CRITICAL safety alert was raised.`
            : `Score saved (${out.scored.totalScore}/${out.scored.maxScore} — ${out.scored.severityLabel}).`,
            'success');
          return;
        }
        case 'ae-review-form': {
          await run(async () => {
            await api(`/adverse-effects/${form.dataset.reportId}/review`, { method: 'POST', body: { outcome: f.outcome.value, note: f.note.value.trim() } });
            closeModal();
            await loadDoctorData();
            if (state.doctorTab === 'patient_detail' && state.selectedPatientId) await loadPatientDetail(state.selectedPatientId);
          }, 'Review saved. The patient can see your note in their portal.');
          return;
        }
        case 'booking-confirm-form': {
          const at = localToIso(f.appointmentAt.value);
          if (!at) { toast('Appointment must look like 2026-12-24 10:30', 'warn'); return; }
          const dxOpt = diagnosisOptionFor(f.diagnosis.value);
          await run(async () => {
            const out = await api(`/booking-requests/${form.dataset.id}/confirm`, {
              method: 'POST',
              body: { diagnosisLabel: f.diagnosis.value, diagnosisCode: dxOpt ? dxOpt.code : 'Unspecified', protocolPace: f.protocolPace.value, appointmentAt: at }
            });
            closeModal();
            await loadDoctorData();
            return out;
          }, (out) => `Confirmed. Registered as ${out.patientPublicId}; session #1 booked. Give the patient this ID to activate their portal.`);
          return;
        }
        case 'booking-decline-form': {
          await run(async () => {
            await api(`/booking-requests/${form.dataset.id}/decline`, { method: 'POST', body: { note: f.note.value.trim() } });
            closeModal();
            await loadDoctorData();
          }, 'Request declined. If they consented, the person gets a WhatsApp saying the clinic will contact them.');
          return;
        }
        case 'unassign-form': {
          await run(async () => {
            await api(`/admin/assignments/${form.dataset.patient}/${form.dataset.doctor}`, { method: 'DELETE' });
            closeModal();
            await loadAdminData();
          }, 'Doctor removed from this patient.');
          return;
        }
        case 'add-doctor-form': {
          await run(async () => {
            await api('/admin/doctors', {
              method: 'POST',
              body: { fullName: f.fullName.value.trim(), email: f.email.value.trim(), medicalRegNo: f.regNo.value.trim(), specialization: f.specialization.value.trim(), phone: f.phone.value.trim() || undefined, password: f.password.value }
            });
            closeModal();
            await loadAdminData();
          }, 'Doctor account created.');
          return;
        }
        default:
          return;
      }
    }

    // ---------------------------------------------------------------------
    // Modals
    // ---------------------------------------------------------------------
    function openRegisterPatientModal() {
      openModal(`
        <div class="p-6">
          <h2 class="text-lg font-bold text-charcoal">Register New Patient</h2>
          <p class="text-xs text-[#6b5a4e] mt-1">Creates a non-guessable Patient ID. The patient activates their portal with a WhatsApp code (only if they consent).</p>
          <form id="reg-patient-form" class="mt-4 space-y-3">
            <input name="name" required minlength="2" placeholder="Full name" class="w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm" />
            <div class="grid grid-cols-2 gap-3">
              <div><label class="block text-xs font-medium text-charcoal mb-1">Date of birth</label><input name="dob" type="date" required max="${new Date().toISOString().slice(0, 10)}" class="w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm" /></div>
              <div><label class="block text-xs font-medium text-charcoal mb-1">Gender (optional)</label>
                <select name="gender" class="w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm bg-white"><option value="">Not specified</option><option>Female</option><option>Male</option><option>Other</option></select></div>
            </div>
            <div class="grid grid-cols-2 gap-3">
              <input name="mobile" required pattern="\\+?[0-9\\- ]{6,20}" title="Digits, optional leading +" placeholder="Mobile +977-98…" class="border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm" />
              <input name="whatsapp" required pattern="\\+?[0-9\\- ]{6,20}" title="Digits, optional leading +" placeholder="WhatsApp +977-98…" class="border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm" />
            </div>
            <label class="flex items-start gap-2 text-xs text-charcoal">
              <input type="checkbox" name="whatsappConsent" class="mt-0.5" />
              <span>Patient consents to PHI-free WhatsApp messages (portal codes and appointment reminders)</span>
            </label>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label class="block text-xs font-medium text-charcoal mb-1">Diagnosis (auto-selects coil)</label>
                <select id="reg-dx-select" name="indication" class="w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm bg-white">
                  ${TMS_COIL_PROTOCOLS.flatMap((e) => e.diagnoses).map((d) => `<option value="${escapeHtml(d.label)}">${escapeHtml(d.label)} — ${escapeHtml(d.code)}</option>`).join('')}
                </select>
                <input type="hidden" name="dxCode" value="" />
              </div>
              <div>
                <label class="block text-xs font-medium text-charcoal mb-1">Protocol pace</label>
                <select id="reg-pace-select" name="protocolPace" class="w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm bg-white">
                  <option value="normal">Normal (Standard Protocol)</option>
                  <option value="rapid">Rapid (Accelerated Protocol)</option>
                </select>
              </div>
            </div>
            <div id="reg-auto-preview" class="p-2.5 rounded-lg bg-[#f4eff8] border border-[#ddd4e6] text-xs text-[#5f527a]"></div>
            <div>
              <label class="block text-xs font-medium text-charcoal mb-1">First appointment (optional, YYYY-MM-DD HH:mm)</label>
              <input name="firstAppointment" value="${escapeHtml(nextWeekdayAt(10, 0))}" class="w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm tabular-nums" />
            </div>
            <div class="flex justify-end gap-2 pt-2">
              <button type="button" data-action="close-modal" class="btn-secondary text-xs px-3 py-2 rounded-lg">Cancel</button>
              <button type="submit" class="btn-primary text-xs px-4 py-2 rounded-lg">Enroll patient</button>
            </div>
          </form>
        </div>
      `);
      const updateRegPreview = () => {
        const entry = matchCoilForDiagnosis(document.getElementById('reg-dx-select').value);
        const pCfg = entry[document.getElementById('reg-pace-select').value];
        document.getElementById('reg-auto-preview').innerHTML = `Auto-selected: <strong>${escapeHtml(entry.coilName)}</strong><br/>${escapeHtml(pCfg.summary)} (${pCfg.plannedSessions} sessions) • <em>${escapeHtml(pCfg.regulatory)}</em>`;
      };
      document.getElementById('reg-dx-select').addEventListener('change', updateRegPreview);
      document.getElementById('reg-pace-select').addEventListener('change', updateRegPreview);
      updateRegPreview();
    }

    function reasonModal(title, intro, formId, dataAttrs, fields, submitLabel) {
      const attrs = Object.entries(dataAttrs).map(([k, v]) => `data-${k}="${escapeHtml(v)}"`).join(' ');
      openModal(`
        <div class="p-6">
          <h2 class="text-lg font-bold text-charcoal">${escapeHtml(title)}</h2>
          ${intro ? `<p class="text-xs text-[#6b5a4e] mt-1">${escapeHtml(intro)}</p>` : ''}
          <form id="${formId}" ${attrs} class="mt-4 space-y-3">
            ${fields}
            <div class="flex justify-end gap-2 pt-2">
              <button type="button" data-action="close-modal" class="btn-secondary text-xs px-3 py-2 rounded-lg">Cancel</button>
              <button type="submit" class="btn-primary text-xs px-4 py-2 rounded-lg">${escapeHtml(submitLabel)}</button>
            </div>
          </form>
        </div>
      `);
    }

    const INPUT = 'w-full border border-[#d8cfe0] rounded-lg px-3 py-2 text-sm';

    // ---------------------------------------------------------------------
    // Click actions
    // ---------------------------------------------------------------------
    document.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;

      if (action === 'logout') {
        try { await api('/auth/logout', { method: 'POST' }); } catch (_) { /* cookie cleared anyway */ }
        state = createInitialState();
        state.currentView = 'login';
        render();
      } else if (action === 'open-otp-flow') {
        state.otpFlow = { step: 'enter_id', publicId: '', error: '', info: '' };
        state.currentView = 'otp_enroll';
        render();
      } else if (action === 'otp-restart') {
        state.otpFlow.step = 'enter_id';
        state.otpFlow.error = '';
        render();
      } else if (action === 'back-to-login') {
        state.currentView = 'login';
        render();
      } else if (action === 'toggle-sidebar') {
        state.sidebarOpen = !state.sidebarOpen;
        render();
      } else if (action === 'doctor-tab') {
        state.doctorTab = btn.dataset.tab;
        state.sidebarOpen = false;
        render();
        if (btn.dataset.tab !== 'patient_detail') await run(loadDoctorData);
      } else if (action.startsWith('sc-')) {
        await handleScreeningAction(action, btn);
      } else if (action && action.startsWith('bs-')) {
        await handleBookingSettingsAction(action, btn);
      } else if (action === 'admin-tab') {
        state.adminTab = btn.dataset.tab;
        await run(loadAdminData);
      } else if (action === 'patient-tab') {
        state.patientTab = btn.dataset.tab;
        render();
      } else if (action === 'patient-detail-tab') {
        state.patientDetailTab = btn.dataset.tab;
        render();
      } else if (action === 'open-patient') {
        const id = btn.dataset.id;
        await run(async () => {
          await loadPatientDetail(id);
          state.selectedPatientId = id;
          state.doctorTab = 'patient_detail';
          state.patientDetailTab = 'overview';
        });
      } else if (action === 'close-modal') {
        closeModal();
      } else if (action === 'toggle-portal-access') {
        const p = getPatientById(btn.dataset.id);
        if (!p) return;
        const nextVal = !p.portalEnabled;
        reasonModal(
          `${nextVal ? 'Enable' : 'Disable'} Patient Portal Access`,
          nextVal ? 'Allows sign-in again while preserving existing history.' : 'Immediately revokes active sessions and blocks all patient API access. Clinical records are preserved.',
          'portal-toggle-form', { 'patient-id': p.id, enabled: String(nextVal) },
          `<label class="block text-xs font-medium text-charcoal">Required audit reason</label>
           <input name="reason" required minlength="3" value="${nextVal ? 'Clinical review completed — restored access' : 'Paused pending clinician follow-up'}" class="${INPUT}" />`,
          `Confirm ${nextVal ? 'ON' : 'OFF'}`
        );
      } else if (action === 'open-register-patient') {
        openRegisterPatientModal();
      } else if (action === 'open-log-session') {
        const p = getPatientById(btn.dataset.id);
        if (!p) return;
        const nextNum = nextScheduledSession(p) ? nextScheduledSession(p).num : getCompletedSessionsCount(p) + 1;
        reasonModal('Record Deep TMS Session', `${p.name} (${p.publicId})`, 'log-session-form', { 'patient-id': p.id },
          `<div class="grid grid-cols-2 gap-3">
             <div><label class="text-xs font-medium">Session #</label><input name="num" type="number" min="1" required value="${nextNum}" class="mt-1 ${INPUT} tabular-nums" /></div>
             <div><label class="text-xs font-medium">Discomfort (0–10)</label><input name="discomfort" type="number" min="0" max="10" required value="2" class="mt-1 ${INPUT} tabular-nums" /></div>
           </div>
           <div><label class="text-xs font-medium">Parameters</label><input name="params" value="120% MT, 1980 pulses" class="mt-1 ${INPUT}" /></div>
           <div><label class="text-xs font-medium">Doctor observations</label><textarea name="observations" rows="2" required class="mt-1 ${INPUT}" placeholder="Clinical tolerance and response..."></textarea></div>`,
          'Confirm completed');
      } else if (action === 'open-book-session') {
        const p = getPatientById(btn.dataset.id);
        if (!p) return;
        reasonModal('Book Next Session', `${p.name} (${p.publicId})`, 'book-session-form', { 'patient-id': p.id },
          `<label class="text-xs font-medium">Date and time (YYYY-MM-DD HH:mm)</label>
           <input name="plannedAt" required value="${escapeHtml(nextWeekdayAt(10, 0))}" class="${INPUT} tabular-nums" />`,
          'Book session');
      } else if (action === 'open-amend-diagnosis') {
        const p = getPatientById(btn.dataset.id);
        if (!p) return;
        reasonModal('Amend Diagnosis (Preserves History)', 'Creates a new version and re-selects the coil. Prior versions are never overwritten.', 'amend-dx-form', { 'patient-id': p.id },
          `<input name="label" required minlength="2" placeholder="Updated diagnosis label" class="${INPUT}" />
           <input name="code" required placeholder="ICD-10 code (e.g. F42.2)" class="${INPUT}" />
           <input name="reason" required minlength="3" placeholder="Mandatory reason for amendment" class="${INPUT}" />`,
          'Save new version');
      } else if (action === 'open-safety-action') {
        const al = state.safetyAlerts.find((a) => a.id === btn.dataset.id);
        if (!al) return;
        reasonModal('Acknowledge & Record Clinical Action', al.trigger, 'safety-action-form', { 'alert-id': al.id },
          `<textarea name="note" rows="3" required minlength="5" placeholder="Document direct clinician contact, safety plan update, and next review step..." class="${INPUT}"></textarea>`,
          'Record action & acknowledge');
      } else if (action === 'decide-postponement') {
        const decision = btn.dataset.decision;
        await run(async () => {
          await api(`/postponements/${btn.dataset.id}/decision`, { method: 'POST', body: { decision } });
          await loadDoctorData();
          if (state.selectedPatientId && getPatientById(state.selectedPatientId) && !getPatientById(state.selectedPatientId)._summary) {
            await loadPatientDetail(state.selectedPatientId);
          }
        }, `Postponement ${decision.toLowerCase()}. PHI-free WhatsApp update sent if the patient consented.`);
      } else if (action === 'open-postponement-modal') {
        const p = getPatientById(btn.dataset.id);
        if (!p) return;
        reasonModal('Request Appointment Postponement', `Current appointment: ${p.nextAppointment}. Your doctor must approve any schedule change.`, 'pat-postpone-form', {},
          `<div><label class="text-xs font-medium">Reason</label><textarea name="reason" rows="2" required minlength="3" class="mt-1 ${INPUT}"></textarea></div>
           <div><label class="text-xs font-medium">Preferred alternative date (optional)</label><input name="preferredDate" placeholder="e.g. 2026-12-24 10:30" class="mt-1 ${INPUT}" /></div>`,
          'Submit request');
      } else if (action === 'export-pdf-summary') {
        const p = getPatientById(btn.dataset.id);
        if (!p) return;
        run(() => api(`/patients/${p.id}/export-audit`, { method: 'POST' }));
        const last = latestAssessment(p);
        openModal(`
          <div class="p-6">
            <div class="flex items-start justify-between border-b border-[#e5dfea] pb-3">
              <div>
                <h2 class="text-base font-bold text-charcoal">Audited Clinical Summary (Print / PDF)</h2>
                <div class="text-xs text-[#6b5a4e]">Exported by ${escapeHtml(state.currentUser.name)} • ${escapeHtml(nowTimestamp())}</div>
              </div>
              <button data-action="close-modal" class="text-xs text-[#6b5a4e] hover:text-charcoal">✕</button>
            </div>
            <div class="mt-4 space-y-2 text-xs text-charcoal">
              <div><strong>Patient:</strong> ${escapeHtml(p.name)} (${escapeHtml(p.publicId)})</div>
              <div><strong>Diagnosis:</strong> ${escapeHtml(getCurrentDiagnosis(p).label)} (${escapeHtml(getCurrentDiagnosis(p).code)})</div>
              <div><strong>Protocol:</strong> ${escapeHtml(p.protocol)}</div>
              <div><strong>Sessions Completed:</strong> ${getCompletedSessionsCount(p)} / ${p.plannedSessions}</div>
              <div><strong>Latest Score:</strong> ${last ? `${last.score} / ${last.maxScore} (${escapeHtml(last.type)})` : 'None'}</div>
            </div>
            <div class="mt-4 p-2.5 rounded bg-cream text-[11px] text-[#6b5a4e]">This export has been recorded in the audit trail. Use Print → Save as PDF to keep a copy.</div>
            <div class="mt-4 flex justify-end gap-2">
              <button data-action="close-modal" class="btn-secondary text-xs px-3 py-2 rounded-lg">Close</button>
              <button data-action="print-window" class="btn-primary text-xs px-4 py-2 rounded-lg">Print / Save PDF</button>
            </div>
          </div>
        `);
      } else if (action === 'set-protocol-pace') {
        const id = btn.dataset.id;
        const pace = btn.dataset.pace;
        const p = getPatientById(id);
        if (!p || p.protocolPace === pace) return;
        await run(async () => {
          const out = await api(`/patients/${id}/protocol`, { method: 'POST', body: { pace } });
          await refreshDoctor(id);
          return out;
        }, (out) => `Switched to ${out.coil} Coil — ${pace === 'rapid' ? 'Rapid (Accelerated)' : 'Normal (Standard)'} protocol.`);
      } else if (action === 'select-scale') {
        state.selectedScaleId = btn.dataset.id;
        state.scaleTestResult = null;
        render();
      } else if (action === 'save-scale-code') {
        const editor = document.getElementById('scale-code-editor');
        if (!editor) return;
        await run(async () => {
          await api(`/scales/${btn.dataset.id}`, { method: 'PUT', body: { scoringCode: editor.value } });
          await loadDoctorData();
        }, 'Scoring code saved.');
      } else if (action === 'run-scale-code') {
        const editor = document.getElementById('scale-code-editor');
        const inputEl = document.getElementById('scale-test-input');
        if (!editor || !inputEl) return;
        state.scaleTestInput = inputEl.value;
        const sc = state.ratingScales.find((x) => x.id === btn.dataset.id);
        if (sc) sc.scoringCode = editor.value; // keep unsaved edits on screen
        let parsed;
        try { parsed = JSON.parse(inputEl.value); } catch (err) { state.scaleTestResult = { error: 'Test input is not valid JSON: ' + err.message }; render(); return; }
        try {
          // Runs in the server-side sandbox, never in the browser.
          const out = await api('/scales/test-execute', { method: 'POST', body: { scoringCode: editor.value, responses: parsed } });
          state.scaleTestResult = out.result;
        } catch (err) {
          state.scaleTestResult = { error: err.message };
        }
        render();
      } else if (action === 'open-new-scale-modal') {
        reasonModal('Add Rating Scale & Executable Scoring', '', 'new-scale-form', {},
          `<input name="name" required minlength="3" placeholder="Scale name (e.g. OCD Severity Demo)" class="${INPUT}" />
           <div class="grid grid-cols-2 gap-3">
             <input name="code" required pattern="[A-Za-z0-9_\\-]{2,40}" placeholder="Short code (e.g. YBOCS_DEMO)" class="${INPUT} uppercase" />
             <input name="maxScore" type="number" min="1" required value="40" class="${INPUT} tabular-nums" />
           </div>
           <input name="licenseStatus" required value="Clinician-verified" class="${INPUT}" />
           <textarea name="scoringCode" rows="6" spellcheck="false" class="w-full font-mono text-xs bg-[#faf7f1] border border-[#d8cfe0] rounded-lg p-2.5">const items = Array.isArray(responses.items) ? responses.items : [];
const totalScore = items.reduce((a, b) => a + (Number(b) || 0), 0);
const maxScore = 40;
const severityLabel = totalScore >= 24 ? 'Severe' : totalScore >= 16 ? 'Moderate' : 'Mild';
return { totalScore, maxScore, severityLabel, alertTriggered: Boolean(responses.distressFlag) };</textarea>`,
          'Create scale');
      } else if (action === 'open-administer-scale') {
        const p = getPatientById(btn.dataset.id);
        if (!p) return;
        reasonModal('Administer Rating Scale', `${p.name} • Dx: ${getCurrentDiagnosis(p).label}`, 'administer-scale-form', { 'patient-id': p.id },
          `<div>
             <label class="block text-xs font-medium mb-1">Select rating scale</label>
             <select name="scaleId" class="${INPUT} bg-white">
               ${state.ratingScales.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} (${escapeHtml(s.code)})</option>`).join('')}
             </select>
           </div>
           <div><label class="block text-xs font-medium mb-1">Assessment type</label><input name="assessmentType" value="Interim" class="${INPUT}" /></div>
           <div>
             <label class="block text-xs font-medium mb-1">Item scores (comma-separated numbers)</label>
             <input name="items" required value="2, 2, 1, 2, 1, 2, 1, 2, 1" class="w-full font-mono text-xs border border-[#d8cfe0] rounded-lg px-3 py-2" />
           </div>
           <label class="flex items-center gap-2 text-xs text-charcoal">
             <input type="checkbox" name="distressFlag" class="accent-[#B9382C]" />
             <span>Flag distress / safety indicator (triggers alert per scoring code)</span>
           </label>
           <input name="notes" placeholder="Clinician comments (optional)" class="${INPUT}" />`,
          'Execute scoring & save');
      } else if (action === 'open-add-doctor') {
        reasonModal('Add Doctor Account', 'The doctor signs in with this email and password.', 'add-doctor-form', {},
          `<input name="fullName" required minlength="3" placeholder="Full name (e.g. Dr. Asha Karki)" class="${INPUT}" />
           <input name="email" type="email" required placeholder="Clinic email (login)" class="${INPUT}" />
           <div class="grid grid-cols-2 gap-3">
             <input name="regNo" required placeholder="Medical reg. no." class="${INPUT}" />
             <input name="phone" placeholder="Phone (optional)" class="${INPUT}" />
           </div>
           <input name="specialization" required placeholder="Specialization" class="${INPUT}" />
           <input name="password" type="password" required minlength="12" autocomplete="new-password" placeholder="Initial password (min 12 characters)" class="${INPUT}" />`,
          'Create account');
      } else if (action === 'booking-filter') {
        state.bookingFilter = btn.dataset.filter;
        render();
      } else if (action === 'open-booking-confirm') {
        const b = state.bookingRequests.find((x) => x.id === btn.dataset.id);
        if (!b) return;
        const options = TMS_COIL_PROTOCOLS.flatMap((e) => e.diagnoses);
        const preset = b.defaultDiagnosis ? b.defaultDiagnosis.label : options[0].label;
        reasonModal('Confirm Booking & Register Patient',
          `${b.name} • ${b.serviceLabel}. The diagnosis is provisional until your assessment; you can amend it later with a reason.`,
          'booking-confirm-form', { id: b.id },
          `<label class="block text-xs font-medium text-charcoal">Provisional diagnosis (selects the coil)</label>
           <select name="diagnosis" class="${INPUT} bg-white">
             ${options.map((o) => `<option value="${escapeHtml(o.label)}" ${o.label === preset ? 'selected' : ''}>${escapeHtml(o.label)} — ${escapeHtml(o.code)}</option>`).join('')}
           </select>
           <label class="block text-xs font-medium text-charcoal">Protocol pace</label>
           <select name="protocolPace" class="${INPUT} bg-white"><option value="normal">Normal (Standard)</option><option value="rapid">Rapid (Accelerated)</option></select>
           <label class="block text-xs font-medium text-charcoal">First appointment (YYYY-MM-DD HH:mm)</label>
           <input name="appointmentAt" required value="${escapeHtml(b.when)}" class="${INPUT} tabular-nums" />`,
          'Confirm & register');
      } else if (action === 'open-booking-decline') {
        const b = state.bookingRequests.find((x) => x.id === btn.dataset.id);
        if (!b) return;
        reasonModal('Decline Booking Request', `${b.name} • ${b.when}. Your note is internal; the person is only told the clinic will contact them.`,
          'booking-decline-form', { id: b.id },
          `<textarea name="note" rows="3" required minlength="3" class="${INPUT}" placeholder="e.g. Slot double-booked; reception to call and offer Thursday."></textarea>`,
          'Decline request');
      } else if (action === 'ae-filter') {
        state.aeFilter = btn.dataset.filter;
        render();
      } else if (action === 'open-ae-review') {
        const r = state.aeReports.find((x) => x.id === btn.dataset.id)
          || (getPatientById(state.selectedPatientId)?.adverseEffects || []).find((x) => x.id === btn.dataset.id);
        if (!r) return;
        reasonModal('Review Side-effect Report', `${r.category} • ${r.severity}: ${r.description}`, 'ae-review-form', { 'report-id': r.id },
          `<label class="block text-xs font-medium text-charcoal">Outcome</label>
           <select name="outcome" class="${INPUT} bg-white">
             <option value="REVIEWED">Reviewed — no action needed</option>
             <option value="FOLLOW_UP">Reviewed — follow-up arranged</option>
             <option value="PROTOCOL_ADJUSTED">Reviewed — protocol adjusted</option>
             <option value="ESCALATED">Escalated for urgent review</option>
           </select>
           <label class="block text-xs font-medium text-charcoal">Note to the patient (shown in their portal)</label>
           <textarea name="note" rows="3" required minlength="3" class="${INPUT}" placeholder="e.g. Mild headache is common after early sessions. Paracetamol is fine; tell the technician if it returns.">${escapeHtml(r.doctorNote || '')}</textarea>`,
          'Save review');
      } else if (action === 'admin-assign') {
        const pid = btn.dataset.patient;
        const sel = document.getElementById(`assign-${pid}`);
        const primary = document.getElementById(`assign-primary-${pid}`);
        if (!sel) return;
        await run(async () => {
          await api('/admin/assignments', { method: 'POST', body: { patientId: pid, doctorId: sel.value, isPrimary: Boolean(primary && primary.checked) } });
          await loadAdminData();
        }, 'Doctor assigned.');
      } else if (action === 'admin-make-primary') {
        await run(async () => {
          await api('/admin/assignments/primary', { method: 'POST', body: { patientId: btn.dataset.patient, doctorId: btn.dataset.doctor } });
          await loadAdminData();
        }, 'Primary doctor updated.');
      } else if (action === 'admin-unassign') {
        const p = state.adminPatients.find((x) => x.id === btn.dataset.patient);
        const d = p && p.doctors.find((x) => x.doctorId === btn.dataset.doctor);
        if (!p || !d) return;
        reasonModal('Remove Doctor from Patient', `${d.name} will no longer be able to open ${p.name}'s chart.${d.isPrimary ? ' Another assigned doctor becomes primary and takes over open safety alerts.' : ''}`,
          'unassign-form', { patient: p.id, doctor: d.doctorId }, '', 'Remove');
      } else if (action === 'run-reminders') {
        await run(async () => {
          const out = await api('/admin/reminders/run', { method: 'POST' });
          await loadAdminData();
          return out;
        }, (out) => `Reminders sent: ${out.sent}, skipped (no WhatsApp consent): ${out.skipped}, failed: ${out.failed}.`);
      } else if (action === 'print-window') {
        window.print();
      }
    });

    bootstrap();

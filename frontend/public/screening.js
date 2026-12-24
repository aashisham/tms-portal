    // =========================================================================
    // SCREENING TOOLS (loaded before app.js; uses its state, api() and helpers)
    //   Admin:   adds a tool as a JSON definition, tests it, makes it available
    //   Doctor:  sends a tool to a patient, reviews the result, decides what to share
    //   Patient: answers what was sent; sees a result only after the doctor shares it
    // =========================================================================
    const SC_CARD = 'bg-white rounded-xl border border-[#e5dfea] p-5';
    const SC_BLANK = {
      code: 'MY_TOOL',
      name: 'Name of the tool',
      description: 'What it measures and who it is for.',
      license: 'Who owns it and why the clinic may use it',
      instructions: 'Shown to the patient above the questions.',
      options: [{ label: 'No', value: 0 }, { label: 'Yes', value: 1 }],
      questions: [{ id: 'q1', text: 'First question' }, { id: 'q2', text: 'Second question' }],
      bands: [
        { min: 0, max: 0, label: 'Negative', clinician: 'Interpretation for the doctor.', patient: 'Suggested wording for the patient.' },
        { min: 1, max: 2, label: 'Positive', clinician: 'Interpretation for the doctor.', patient: 'Suggested wording for the patient.' }
      ],
      alerts: []
    };

    function initialScreeningState() {
      return {
        adminTools: [], templates: [], editor: null,
        tools: [], assignments: [],
        mine: { toAnswer: [], answered: [] }, openId: null, answers: {}, urgent: false
      };
    }

    async function loadAdminScreening() {
      const d = await api('/admin/screening-tools');
      state.screening.adminTools = d.tools;
      state.screening.templates = d.templates;
    }
    async function loadDoctorScreening() {
      const d = await api('/screening');
      state.screening.tools = d.tools;
      state.screening.assignments = d.assignments;
    }
    async function loadMyScreening() {
      state.screening.mine = await api('/me/portal/screenings');
    }

    const scWaiting = () => state.screening.assignments.filter((a) => a.status === 'SUBMITTED');

    // One question as radio buttons or a text box. Values are option positions, never scores.
    function scQuestion(q, i, answers) {
      const a = answers[q.id];
      return `
        <fieldset class="py-4 border-b border-[#efe9f3]">
          <legend class="text-sm font-medium text-charcoal float-left w-full mb-2">${i + 1}. ${escapeHtml(q.text)}${q.required ? '' : ' <span class="text-xs font-normal text-[#6b5a4e]">(optional)</span>'}</legend>
          <div class="clear-both"></div>
          ${q.type === 'text'
            ? `<textarea data-sc-answer="${escapeHtml(q.id)}" name="sc_${escapeHtml(q.id)}" aria-label="${escapeHtml(q.text)}" rows="2" maxlength="2000" ${q.required ? 'required' : ''} class="${INPUT}">${escapeHtml(a || '')}</textarea>`
            : `<div class="grid sm:grid-cols-2 gap-2">${q.options.map((label, n) => `
              <label class="flex items-center gap-2.5 px-3 py-2.5 rounded-lg border border-[#e5dfea] text-sm cursor-pointer hover:bg-cream">
                <input type="radio" data-sc-answer="${escapeHtml(q.id)}" name="sc_${escapeHtml(q.id)}" value="${n}" ${q.required ? 'required' : ''} ${a === n ? 'checked' : ''} class="accent-[#bd4488]" />
                <span>${escapeHtml(label)}</span>
              </label>`).join('')}</div>`}
        </fieldset>`;
    }

    // ---------------------------------------------------------------- Admin
    function renderAdminScreening() {
      const S = state.screening;
      if (S.editor) return renderScreeningEditor(S.editor);
      return `
        <h1 class="text-xl font-bold text-charcoal">Screening Tools</h1>
        <p class="text-sm text-[#6b5a4e] mt-1 mb-4">Add questionnaires as code, with scoring and interpretation. A tool reaches a patient only after you make it available and the treating doctor sends it to them. Patients' answers and results are not visible here.</p>
        <div class="${SC_CARD} mb-4">
          <h2 class="text-sm font-semibold text-charcoal mb-3">Add a tool</h2>
          <div class="flex flex-wrap gap-2">
            ${S.templates.map((t, i) => `<button data-action="sc-new" data-template="${i}" class="btn-secondary text-xs px-3 py-2 rounded-lg">Start from ${escapeHtml(t.label)}</button>`).join('')}
            <button data-action="sc-new" class="btn-primary text-xs px-3 py-2 rounded-lg">Start from blank</button>
          </div>
        </div>
        <div class="space-y-3">
          ${S.adminTools.map((t) => `
            <div class="${SC_CARD} flex flex-wrap items-center justify-between gap-3" data-sc-tool="${escapeHtml(t.code)}">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-sm font-semibold text-charcoal">${escapeHtml(t.definition.name)}</span>
                  <span class="text-xs font-medium px-2 py-0.5 rounded-full ${t.is_available ? 'bg-[#EEF3EC] text-[#3F6344]' : 'bg-[#efe9f3] text-[#5f527a]'}">${t.is_available ? 'Available to doctors' : 'Off'}</span>
                </div>
                <div class="text-xs text-[#6b5a4e] mt-1">${escapeHtml(t.code)} • version ${t.version_no} • ${t.definition.questions.length} questions • sent ${t.times_sent} time${t.times_sent === 1 ? '' : 's'}</div>
                <div class="text-xs text-[#6b5a4e] mt-0.5">Last saved ${escapeHtml(fmtDateTime(t.updated_at))} by ${escapeHtml(t.updated_by || 'admin')}</div>
              </div>
              <div class="flex gap-2">
                <button data-action="sc-edit" data-id="${escapeHtml(t.id)}" class="btn-secondary text-xs px-3 py-2 rounded-lg">Edit code</button>
                <button data-action="sc-available" data-id="${escapeHtml(t.id)}" data-value="${!t.is_available}" class="${t.is_available ? 'btn-secondary' : 'btn-primary'} text-xs px-3 py-2 rounded-lg">${t.is_available ? 'Turn off' : 'Make available'}</button>
              </div>
            </div>`).join('') || `<div class="${SC_CARD} text-center text-sm text-[#6b5a4e]">No screening tools yet.</div>`}
        </div>`;
    }

    function renderScreeningEditor(E) {
      const c = E.check;
      return `
        <button data-action="sc-close" class="text-xs font-medium text-teal-deep hover:underline mb-3">← Back to screening tools</button>
        <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <h1 class="text-xl font-bold text-charcoal">${E.id ? 'Edit' : 'Add'} screening tool</h1>
            <p class="text-sm text-[#6b5a4e] mt-1">${E.id ? 'Saving makes a new version. Questionnaires already sent keep the version they were sent with.' : 'New tools start switched off, so you can test first.'}</p>
          </div>
          <div class="flex gap-2">
            <button data-action="sc-check" class="btn-secondary text-xs px-3 py-2 rounded-lg">Check and preview</button>
            <button data-action="sc-save" class="btn-primary text-xs px-4 py-2 rounded-lg">Save</button>
          </div>
        </div>
        ${E.errors.length ? `<div role="alert" class="mb-4 p-3 rounded-lg bg-alert-bg border border-alert-border text-xs text-[#8E271E]"><div class="font-semibold mb-1">Please fix:</div><ul class="list-disc pl-4 space-y-1">${E.errors.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>` : ''}
        <div class="grid lg:grid-cols-2 gap-5 items-start">
          <div class="${SC_CARD}">
            <label for="sc-code" class="block text-sm font-semibold text-charcoal mb-2">Definition (JSON)</label>
            <textarea id="sc-code" spellcheck="false" class="w-full font-mono text-xs bg-[#faf7f1] border border-[#d8cfe0] rounded-lg p-3 leading-relaxed" style="height:34rem">${escapeHtml(E.text)}</textarea>
            <details class="mt-3 text-xs text-[#5a4a3f]">
              <summary class="cursor-pointer font-medium text-teal-deep">What each field does</summary>
              <ul class="mt-2 space-y-1.5 list-disc pl-4">
                <li><code>options</code>: the shared answers and their scores. A question can have its own <code>options</code>.</li>
                <li><code>questions</code>: each needs an <code>id</code> and <code>text</code>. Add <code>"scored": false</code> to leave one out of the total, <code>"required": false</code> to make an unscored one optional, or <code>"type": "text"</code> with <code>"scored": false</code> for a written answer.</li>
                <li>For a reverse-scored item, give that question its own <code>options</code> with the values reversed.</li>
                <li><code>multiplier</code>: multiplies every score, for tools that need it (for example 2).</li>
                <li><code>bands</code>: the interpretation for each score range. <code>clinician</code> is for the doctor. <code>patient</code> is suggested wording the doctor can change before sharing.</li>
                <li><code>subscales</code>: <code>[{ "id": "s1", "name": "Sleep", "questions": ["q1", "q2"] }]</code>, with optional <code>bands</code> of <code>min</code>, <code>max</code> and <code>label</code>.</li>
                <li><code>alerts</code>: raise a safety alert for the primary doctor when a question's value, or the <code>"total": true</code>, is <code>atLeast</code> a number. <code>CRITICAL</code> also shows the patient crisis guidance.</li>
              </ul>
            </details>
          </div>
          <div class="${SC_CARD}">
            <h2 class="text-sm font-semibold text-charcoal">Preview</h2>
            ${c ? `
              <p class="text-xs text-[#6b5a4e] mt-1">Scores go from ${c.range.min} to ${c.range.max}. Answer as a patient would, then see the interpretation. Nothing here is saved.</p>
              <form id="sc-try-form" class="mt-2">
                <div class="text-base font-semibold text-charcoal mt-3">${escapeHtml(c.preview.name)}</div>
                <p class="text-xs text-[#6b5a4e] mt-1">${escapeHtml(c.preview.instructions)}</p>
                ${c.preview.questions.map((q, i) => scQuestion(q, i, E.answers)).join('')}
                <button type="submit" class="btn-primary text-xs px-4 py-2 rounded-lg mt-4">Score these answers</button>
              </form>
              ${c.result ? `<div id="sc-try-result" class="mt-4">${scResult(c.result)}
                <div class="mt-3 text-xs"><span class="font-semibold">Suggested wording for the patient:</span> ${escapeHtml(c.result.band.patient)}</div>
                <div class="mt-2 text-xs"><span class="font-semibold">Safety alerts raised:</span> ${c.result.alerts.map((a) => `${escapeHtml(a.severity)}: ${escapeHtml(a.message)}`).join('; ') || 'none'}</div></div>` : ''}
            ` : '<p class="text-xs text-[#6b5a4e] mt-1">Press <b>Check and preview</b> to test the questions, scoring and interpretation.</p>'}
          </div>
        </div>`;
    }

    function scResult(r) {
      return `
        <div class="p-3 rounded-lg bg-[#f4eff8] border border-[#ddd4e6] text-sm">
          <div><span class="text-lg font-bold tabular-nums">${r.total}</span> <span class="text-xs text-[#6b5a4e]">of ${r.max}</span> <span class="ml-2 font-semibold text-[#5f527a]">${escapeHtml(r.band.label)}</span></div>
          <div class="text-xs text-charcoal mt-1">${escapeHtml(r.band.clinician)}</div>
          ${r.subscales.map((s) => `<div class="text-xs mt-1">${escapeHtml(s.name)}: <b class="tabular-nums">${s.score}</b> of ${s.max}${s.label ? ` (${escapeHtml(s.label)})` : ''}</div>`).join('')}
        </div>`;
    }

    function scAlerts(r) {
      return r.alerts.map((x) => `<div class="text-xs p-2.5 rounded-lg bg-alert-bg border border-alert-border text-[#8E271E]">${escapeHtml(x.message)} Record your action under Safety Alerts.</div>`).join('');
    }

    function scParse() {
      const E = state.screening.editor;
      try {
        return JSON.parse(E.text);
      } catch (err) {
        E.errors = [`This is not valid JSON: ${err.message}`];
        return null;
      }
    }

    // Turns a path such as definition.bands.1.min into "bands, item 2, min".
    function scErrors(err) {
      if (!err.details) return [err.message];
      return err.details.map((d) => {
        const path = d.path.split('.').filter((x) => x !== 'definition').map((x) => (/^\d+$/.test(x) ? `item ${Number(x) + 1}` : x)).join(', ');
        return (path ? `${path}: ` : '') + d.message;
      });
    }

    async function scCheck(withAnswers) {
      const E = state.screening.editor;
      E.errors = [];
      const definition = scParse();
      if (definition) {
        try {
          E.check = await api('/admin/screening-tools/check', { method: 'POST', body: { definition, answers: withAnswers ? E.answers : undefined } });
        } catch (err) {
          E.errors = scErrors(err);
          if (!withAnswers) E.check = null;
        }
      }
      render();
    }

    // --------------------------------------------------------------- Doctor
    function scStatus(a) {
      if (a.status === 'ASSIGNED') return ['Waiting for patient', 'bg-[#EBF2F8] text-[#2B5D84]'];
      if (a.status === 'SUBMITTED') return ['Ready for your review', 'bg-[#fff7e6] text-[#7a5a12]'];
      if (a.status === 'WITHDRAWN') return ['Withdrawn', 'bg-[#efe9f3] text-[#6b5a4e]'];
      return a.released_at ? ['Shared with patient', 'bg-[#EEF3EC] text-[#3F6344]'] : ['Reviewed, not shared', 'bg-[#efe9f3] text-[#5f527a]'];
    }

    function scAssignmentCard(a, showPatient) {
      const [label, cls] = scStatus(a);
      return `
        <div class="${SC_CARD}" data-sc-assignment="${escapeHtml(a.id)}">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0">
              ${showPatient ? `<div class="text-xs font-medium text-teal-deep">${escapeHtml(a.patient_name)} (${escapeHtml(a.patient_public_id)})</div>` : ''}
              <div class="text-sm font-semibold text-charcoal">${escapeHtml(a.name)}</div>
              <div class="text-xs text-[#6b5a4e] mt-0.5">Sent ${escapeHtml(fmtDateTime(a.assigned_at))} by ${escapeHtml(a.assigned_by_name)}${a.due_date ? ` • due ${escapeHtml(a.due_date)}` : ''}${a.submitted_at ? ` • answered ${escapeHtml(fmtDateTime(a.submitted_at))}` : ''}</div>
              <span class="inline-block mt-2 text-xs font-medium px-2 py-0.5 rounded-full ${cls}">${label}</span>
            </div>
            ${a.status === 'ASSIGNED' ? `<button data-action="sc-withdraw" data-id="${escapeHtml(a.id)}" class="btn-secondary text-xs px-3 py-1.5 rounded-lg">Withdraw</button>` : ''}
            ${a.result ? `<button data-action="sc-review" data-id="${escapeHtml(a.id)}" class="${a.status === 'SUBMITTED' ? 'btn-primary' : 'btn-secondary'} text-xs px-3 py-1.5 rounded-lg">${a.status === 'SUBMITTED' ? 'Review result' : 'Open or change'}</button>` : ''}
          </div>
          ${a.result ? `<div class="mt-3 space-y-2">${scResult(a.result)}${scAlerts(a.result)}</div>` : ''}
        </div>`;
    }

    function renderDoctorScreening() {
      const all = state.screening.assignments.filter((a) => a.status !== 'WITHDRAWN');
      const waiting = scWaiting();
      const rest = all.filter((a) => a.status !== 'SUBMITTED');
      return `
        <h1 class="text-xl font-bold text-charcoal">Screening Results</h1>
        <p class="text-sm text-[#6b5a4e] mt-1 mb-4">Patients see a result only after you share it. To send a questionnaire, open the patient's chart and choose Screening.</p>
        <h2 class="text-sm font-semibold text-charcoal mb-2">Ready for your review (${waiting.length})</h2>
        <div class="space-y-3 mb-6">${waiting.map((a) => scAssignmentCard(a, true)).join('') || `<div class="${SC_CARD} text-sm text-[#6b5a4e]">Nothing waiting.</div>`}</div>
        <h2 class="text-sm font-semibold text-charcoal mb-2">Sent and reviewed (${rest.length})</h2>
        <div class="space-y-3">${rest.map((a) => scAssignmentCard(a, true)).join('') || `<div class="${SC_CARD} text-sm text-[#6b5a4e]">Nothing sent yet.</div>`}</div>`;
    }

    function renderPatientScreeningTab(p) {
      const S = state.screening;
      const list = S.assignments.filter((a) => a.patient_id === p.id);
      return `
        <div class="${SC_CARD} mb-4">
          <h3 class="text-sm font-semibold text-charcoal">Send a questionnaire</h3>
          <p class="text-xs text-[#6b5a4e] mt-0.5 mb-3">It appears in the patient's portal as soon as you send it. You review the result before they can see it.</p>
          ${!p.portalEnabled ? '<p class="text-xs mb-3 px-3 py-2 rounded-lg bg-[#fff7e6] text-[#7a5a12]">This patient\'s portal access is off, so they will not see it until you turn access on.</p>' : ''}
          ${S.tools.length ? `
            <form id="sc-assign-form" data-patient-id="${escapeHtml(p.id)}" class="grid sm:grid-cols-2 gap-3">
              <label class="text-xs font-medium">Questionnaire
                <select name="toolId" required class="mt-1 ${INPUT} bg-white font-normal">${S.tools.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`).join('')}</select></label>
              <label class="text-xs font-medium">Answer by (optional)<input name="dueDate" type="date" class="mt-1 ${INPUT} font-normal" /></label>
              <label class="text-xs font-medium sm:col-span-2">Note to the patient (optional)<input name="note" maxlength="500" class="mt-1 ${INPUT} font-normal" placeholder="e.g. Please fill this in before Thursday's session." /></label>
              <div class="sm:col-span-2"><button type="submit" class="btn-primary text-xs px-4 py-2 rounded-lg">Send to patient portal</button></div>
            </form>` : '<p class="text-xs text-[#6b5a4e]">No screening tools are available yet. The clinic admin adds them under Screening Tools.</p>'}
        </div>
        <div class="space-y-3">${list.map((a) => scAssignmentCard(a, false)).join('') || `<div class="${SC_CARD} text-sm text-[#6b5a4e]">Nothing sent to this patient yet.</div>`}</div>`;
    }

    function openScreeningReview(a) {
      const reviewed = a.status === 'REVIEWED';
      // The band wording only reflects the total. After a self-harm or other critical answer it could
      // read as false reassurance, so the doctor writes the message from scratch.
      const critical = a.result.alerts.some((x) => x.severity === 'CRITICAL');
      reasonModal(`Review: ${a.name}`, `${a.patient_name} (${a.patient_public_id}) • answered ${fmtDateTime(a.submitted_at)}`, 'sc-review-form', { id: a.id },
        `${scResult(a.result)}
         ${scAlerts(a.result)}
         <details class="text-xs"><summary class="cursor-pointer font-medium text-teal-deep">See all answers</summary>
           <ol class="mt-2 space-y-2">${a.answers.map((x, i) => `<li><div class="text-[#6b5a4e]">${i + 1}. ${escapeHtml(x.text)}</div><div class="font-medium">${x.answer === null ? 'Not answered' : escapeHtml(x.answer)}${x.value === null ? '' : ` (${x.value})`}</div></li>`).join('')}</ol>
         </details>
         <label class="block text-xs font-medium">Clinical note (never shown to the patient)
           <textarea name="clinicianNote" rows="2" maxlength="5000" class="mt-1 ${INPUT} font-normal">${escapeHtml(a.clinician_note || '')}</textarea></label>
         <fieldset class="space-y-1.5 text-sm">
           <legend class="text-xs font-medium mb-1">Can the patient see this result?</legend>
           <label class="flex items-center gap-2"><input type="radio" name="share" value="no" required ${reviewed && !a.released_at ? 'checked' : ''} /> No, keep it private</label>
           <label class="flex items-center gap-2"><input type="radio" name="share" value="yes" required ${a.released_at ? 'checked' : ''} /> Yes, share the message below</label>
         </fieldset>
         <label class="block text-xs font-medium">Message to the patient
           <textarea name="patientMessage" rows="4" maxlength="2000" class="mt-1 ${INPUT} font-normal" placeholder="${critical ? 'No wording is suggested because of the safety alert. Please write this yourself, after contacting the patient.' : ''}">${escapeHtml(a.patient_message || (critical ? '' : a.result.band.patient))}</textarea></label>
         <label class="flex items-center gap-2 text-xs"><input type="checkbox" name="shareScore" ${a.share_score ? 'checked' : ''} /> Also show the score and level (${a.result.total} of ${a.result.max}, ${escapeHtml(a.result.band.label)})</label>`,
        'Save review');
    }

    // -------------------------------------------------------------- Patient
    function renderMyScreeningHome() {
      const S = state.screening;
      const shared = S.mine.answered.filter((a) => a.shared);
      return `
        ${S.urgent ? `
          <div role="alert" class="p-4 rounded-2xl bg-alert-bg border border-alert-border text-sm text-[#6B2F2A]">
            <div class="font-semibold">Thank you for telling us. You do not have to manage this alone.</div>
            <p class="mt-1">Your doctor has been alerted. If you feel unsafe or might act on these thoughts, call emergency services or the clinic now, and stay with someone you trust. Please do not wait for a reply here.</p>
          </div>` : ''}
        ${S.mine.toAnswer.map((t) => `
          <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
            <div class="text-xs font-medium text-teal-deep">Questionnaire from your doctor</div>
            <h2 class="text-base font-semibold text-charcoal mt-1">${escapeHtml(t.name)}</h2>
            <div class="text-xs text-[#6b5a4e] mt-1">${t.questions.length} questions${t.dueDate ? ` • please answer by ${escapeHtml(t.dueDate)}` : ''}</div>
            ${t.note ? `<p class="text-sm text-charcoal mt-2">${escapeHtml(t.note)}</p>` : ''}
            <button data-action="sc-open" data-id="${escapeHtml(t.id)}" class="btn-primary mt-4 px-4 py-2 rounded-lg text-sm font-medium">Start</button>
          </div>`).join('')}
        ${shared.map((a) => `
          <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
            <div class="text-xs font-medium text-teal-deep">Result shared by your doctor</div>
            <h2 class="text-base font-semibold text-charcoal mt-1">${escapeHtml(a.name)}</h2>
            <div class="text-xs text-[#6b5a4e] mt-1">Answered ${escapeHtml(fmtDate(a.submittedAt))}</div>
            <p class="text-sm text-charcoal mt-3 whitespace-pre-line">${escapeHtml(a.shared.message)}</p>
            ${a.shared.score ? `<div class="mt-3 text-sm"><b class="tabular-nums">${a.shared.score.total}</b> of ${a.shared.score.max} • ${escapeHtml(a.shared.score.label)}</div>` : ''}
            <p class="text-xs text-[#6b5a4e] mt-3">A questionnaire is not a diagnosis. Please ask your doctor about anything that worries you.</p>
          </div>`).join('')}
        ${S.mine.answered.filter((a) => !a.shared).map((a) => `
          <div class="bg-white rounded-2xl border border-[#e5dfea] px-5 py-4 text-sm">
            <span class="font-medium">${escapeHtml(a.name)}</span>
            <span class="text-xs text-[#6b5a4e] block mt-0.5">Sent to your doctor on ${escapeHtml(fmtDate(a.submittedAt))}. They will discuss it with you.</span>
          </div>`).join('')}`;
    }

    function renderMyScreeningForm() {
      const S = state.screening;
      const t = S.mine.toAnswer.find((x) => x.id === S.openId);
      if (!t) return renderMyScreeningHome();
      return `
        <div class="bg-white rounded-2xl border border-[#e5dfea] p-5">
          <button data-action="patient-tab" data-tab="overview" class="text-xs font-medium text-teal-deep hover:underline">← Back</button>
          <h2 class="text-base font-semibold text-charcoal mt-3">${escapeHtml(t.name)}</h2>
          <p class="text-sm text-[#5a4a3f] mt-1">${escapeHtml(t.instructions)}</p>
          <form id="sc-answer-form" data-id="${escapeHtml(t.id)}">
            ${t.questions.map((q, i) => scQuestion(q, i, S.answers)).join('')}
            <p class="text-xs text-[#6b5a4e] mt-4">Only your care team sees your answers. If you need help right now, call emergency services or the clinic instead of waiting for a reply.</p>
            <button type="submit" class="btn-primary w-full mt-3 py-2.5 rounded-lg text-sm font-medium">Send to my doctor</button>
          </form>
        </div>`;
    }

    // --------------------------------------------------------------- Events
    // Typing and choosing update the draft without re-rendering, so a failed send never loses answers.
    document.addEventListener('input', (e) => {
      const S = state.screening;
      if (e.target.id === 'sc-code' && S.editor) { S.editor.text = e.target.value; return; }
      const qid = e.target.dataset && e.target.dataset.scAnswer;
      if (!qid) return;
      const answers = S.editor ? S.editor.answers : S.answers;
      answers[qid] = e.target.type === 'radio' ? Number(e.target.value) : e.target.value;
    });

    async function handleScreeningAction(action, btn) {
      const S = state.screening;
      if (action === 'sc-new' || action === 'sc-edit') {
        const tool = action === 'sc-edit' ? S.adminTools.find((t) => t.id === btn.dataset.id) : null;
        const template = btn.dataset.template !== undefined ? S.templates[Number(btn.dataset.template)] : null;
        const definition = tool ? tool.definition : template ? template.definition : SC_BLANK;
        const text = scPretty(definition);
        S.editor = { id: tool ? tool.id : null, text, saved: text, errors: [], check: null, answers: {} };
        render();
      } else if (action === 'sc-close') {
        if (S.editor.text !== S.editor.saved && !btn.dataset.sure) {
          btn.dataset.sure = '1';
          btn.textContent = 'You have unsaved changes. Click again to leave without saving.';
          return;
        }
        S.editor = null;
        render();
      } else if (action === 'sc-check') {
        S.editor.answers = {};
        await scCheck(false);
      } else if (action === 'sc-save') {
        const E = S.editor;
        E.errors = [];
        const definition = scParse();
        if (!definition) { render(); return; }
        btn.disabled = true;
        try {
          await api('/admin/screening-tools' + (E.id ? `/${E.id}` : ''), { method: E.id ? 'PUT' : 'POST', body: { definition } });
          S.editor = null;
          toast(E.id ? 'Saved as a new version.' : 'Saved. Make it available when you are ready for doctors to use it.', 'success');
          await loadAdminScreening();
        } catch (err) {
          E.errors = scErrors(err);
        }
        render();
      } else if (action === 'sc-available') {
        const available = btn.dataset.value === 'true';
        await run(async () => {
          await api(`/admin/screening-tools/${btn.dataset.id}/availability`, { method: 'POST', body: { available } });
          await loadAdminScreening();
        }, available ? 'Doctors can now send this tool.' : 'Turned off. Questionnaires already sent stay open.');
      } else if (action === 'sc-withdraw') {
        await run(async () => {
          await api(`/screening/assignments/${btn.dataset.id}/withdraw`, { method: 'POST' });
          await loadDoctorScreening();
        }, 'Withdrawn. The patient can no longer see it.');
      } else if (action === 'sc-review') {
        const a = S.assignments.find((x) => x.id === btn.dataset.id);
        if (a) openScreeningReview(a);
      } else if (action === 'sc-open') {
        if (S.openId !== btn.dataset.id) S.answers = {};
        S.openId = btn.dataset.id;
        state.patientTab = 'screening';
        render();
        window.scrollTo(0, 0);
      }
    }

    // Two-space JSON, but short objects such as options stay on one line.
    function scPretty(definition) {
      return JSON.stringify(definition, null, 2).replace(/\{\n\s+([^{}[\]]+?)\n\s+\}/g, (whole, inner) => {
        const line = `{ ${inner.replace(/\n\s+/g, ' ')} }`;
        return line.length <= 90 ? line : whole;
      });
    }

    // Returns true when the form belongs to this file.
    async function handleScreeningForm(form) {
      const f = form.elements;
      const S = state.screening;
      if (form.id === 'sc-try-form') {
        await scCheck(true);
        const out = document.getElementById('sc-try-result');
        if (out) out.scrollIntoView({ block: 'nearest' });
        return true;
      }
      if (form.id === 'sc-assign-form') {
        await run(async () => {
          await api(`/screening/patients/${form.dataset.patientId}/assign`, {
            method: 'POST', body: { toolId: f.toolId.value, dueDate: f.dueDate.value || undefined, note: f.note.value.trim() || undefined }
          });
          await loadDoctorScreening();
        }, 'Sent to the patient\'s portal.');
        return true;
      }
      if (form.id === 'sc-review-form') {
        const share = f.share.value === 'yes';
        await run(async () => {
          await api(`/screening/assignments/${form.dataset.id}/review`, {
            method: 'POST', body: { share, shareScore: f.shareScore.checked, patientMessage: f.patientMessage.value, clinicianNote: f.clinicianNote.value }
          });
          closeModal();
          await loadDoctorScreening();
        }, share ? 'Shared. The patient can now see your message.' : 'Saved. The patient cannot see this result.');
        return true;
      }
      if (form.id === 'sc-answer-form') {
        await run(async () => {
          const out = await api(`/me/portal/screenings/${form.dataset.id}/submit`, { method: 'POST', body: { answers: S.answers } });
          S.urgent = out.urgent;
          S.openId = null;
          S.answers = {};
          state.patientTab = 'overview';
          await loadMyScreening();
          window.scrollTo(0, 0);
        }, 'Sent to your doctor. Thank you.');
        return true;
      }
      return false;
    }

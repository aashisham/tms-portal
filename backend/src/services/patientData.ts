import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import crypto from 'crypto';
import { ProtocolPace, selectProtocolForDiagnosis } from './protocols';

/** SQL expression for a user's display name (doctor name, patient name or login id). */
export const AUTHOR_NAME_SQL = (alias: string) =>
  `COALESCE((SELECT full_name FROM doctor_profiles WHERE user_id = ${alias}),
            (SELECT full_name FROM patient_accounts WHERE user_id = ${alias}),
            (SELECT login_id FROM users WHERE id = ${alias}))`;

/** Primary (or any active) doctor for a patient — used to route patient-originated alerts. */
export async function primaryDoctorFor(patientId: string, client: PoolClient | typeof pool = pool) {
  const { rows } = await client.query(
    `SELECT d.id, d.full_name
       FROM patient_doctor_assignments a
       JOIN doctor_profiles d ON d.id = a.doctor_id
      WHERE a.patient_id = $1 AND a.unassigned_at IS NULL
      ORDER BY a.is_primary DESC, a.assigned_at ASC
      LIMIT 1`,
    [patientId]
  );
  return rows[0] as { id: string; full_name: string } | undefined;
}

/** Creates a new treatment-plan row (plans are versioned, never overwritten). */
export async function createTreatmentPlan(
  client: PoolClient,
  params: { patientId: string; diagnosisVersionId: string; diagnosisText: string; indication: string; pace: ProtocolPace; authorUserId: string }
) {
  const { entry, selected } = selectProtocolForDiagnosis(params.diagnosisText, params.pace);
  await client.query(
    `INSERT INTO treatment_plans
      (patient_id, diagnosis_version_id, indication, coil, protocol_pace, protocol_summary, planned_frequency, planned_session_count, regulatory_note, authored_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [params.patientId, params.diagnosisVersionId, params.indication, entry.coil, params.pace, selected.summary, selected.frequency, selected.plannedSessions, selected.regulatory, params.authorUserId]
  );
  return { entry, selected };
}

/** Full chart for one patient. `forPatient` strips staff-only data (notes, observations). */
export async function loadPatientDetail(patientId: string, opts: { forPatient: boolean }) {
  const { rows: pRows } = await pool.query(
    `SELECT p.id, p.patient_public_id, p.full_name, p.dob, p.gender, p.mobile, p.whatsapp, p.whatsapp_consent,
            p.emergency_contact, p.status, p.portal_enabled, p.portal_toggle_reason, p.portal_toggled_at,
            ${AUTHOR_NAME_SQL('p.portal_toggled_by')} AS portal_toggled_by_name, p.created_at
       FROM patient_accounts p WHERE p.id = $1`,
    [patientId]
  );
  const patient = pRows[0];
  if (!patient) return null;

  const [doctor, dx, plan, sessions, assessments, adverse, notes] = await Promise.all([
    primaryDoctorFor(patientId),
    pool.query(
      `SELECT id, version_no, code, label, amendment_reason, created_at, ${AUTHOR_NAME_SQL('authored_by')} AS author_name
         FROM diagnosis_versions WHERE patient_id = $1 ORDER BY version_no DESC`,
      [patientId]
    ),
    pool.query(
      `SELECT coil, protocol_pace, protocol_summary, planned_frequency, planned_session_count, regulatory_note, indication
         FROM treatment_plans WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [patientId]
    ),
    pool.query(
      `SELECT s.id, s.session_number, s.planned_at, s.actual_at, s.status, s.protocol_snapshot, s.coil_snapshot,
              s.parameters_json, s.discomfort_score, s.experience_rating, s.doctor_observations, s.interventions,
              d.full_name AS operator_name
         FROM tms_sessions s LEFT JOIN doctor_profiles d ON d.id = s.treating_doctor_id
        WHERE s.patient_id = $1 ORDER BY s.session_number DESC`,
      [patientId]
    ),
    pool.query(
      `SELECT a.id, a.assessment_type, a.total_score, a.max_score, a.severity_label, a.alert_triggered,
              a.clinical_comments, a.completed_at, r.name AS scale_name, r.code AS scale_code, r.version AS scale_version
         FROM assessment_submissions a JOIN rating_scales r ON r.id = a.scale_id
        WHERE a.patient_id = $1 ORDER BY a.completed_at ASC`,
      [patientId]
    ),
    pool.query(
      `SELECT id, category, severity, description, doctor_review_status, doctor_note, created_at, reviewed_at
         FROM adverse_effect_reports WHERE patient_id = $1 ORDER BY created_at DESC`,
      [patientId]
    ),
    opts.forPatient
      ? Promise.resolve({ rows: [] as any[] })
      : pool.query(
          `SELECT id, note_text, created_at, ${AUTHOR_NAME_SQL('authored_by')} AS author_name
             FROM clinical_notes WHERE patient_id = $1 ORDER BY created_at DESC`,
          [patientId]
        ),
  ]);

  const sessionRows = sessions.rows.map((s: any) =>
    opts.forPatient ? { ...s, doctor_observations: null, interventions: null } : s
  );
  const nextScheduled = sessionRows
    .filter((s: any) => s.status === 'SCHEDULED' && s.planned_at)
    .sort((a: any, b: any) => new Date(a.planned_at).getTime() - new Date(b.planned_at).getTime())[0];

  return {
    patient,
    doctor: doctor || null,
    diagnoses: dx.rows,
    plan: plan.rows[0] || null,
    sessions: sessionRows,
    nextAppointment: nextScheduled ? nextScheduled.planned_at : null,
    assessments: opts.forPatient
      ? assessments.rows.map((a: any) => ({ id: a.id, assessment_type: a.assessment_type, completed_at: a.completed_at, scale_name: a.scale_name }))
      : assessments.rows,
    adverseEffects: adverse.rows,
    clinicalNotes: notes.rows,
  };
}

export function generatePatientPublicId(): string {
  const chunk = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `PT-${chunk()}-${chunk()}`;
}

/**
 * Creates a patient with primary doctor, diagnosis v1, treatment plan and (optionally) session #1.
 * Must run inside the caller's transaction.
 */
export async function registerPatient(
  client: PoolClient,
  p: {
    fullName: string; dob: string; gender?: string | null; mobile: string; whatsapp: string; whatsappConsent: boolean;
    diagnosisLabel: string; diagnosisCode: string; protocolPace: ProtocolPace; firstAppointmentAt?: string | null;
    doctorId: string; authorUserId: string;
  }
) {
  const publicId = generatePatientPublicId();
  const { entry, selected } = selectProtocolForDiagnosis(`${p.diagnosisLabel} ${p.diagnosisCode}`, p.protocolPace);
  const { rows: pRows } = await client.query(
    `INSERT INTO patient_accounts
      (patient_public_id, full_name, dob, gender, mobile, whatsapp, whatsapp_consent, enrolled_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [publicId, p.fullName, p.dob, p.gender || null, p.mobile, p.whatsapp, p.whatsappConsent, p.doctorId]
  );
  const patient = pRows[0];
  await client.query(
    `INSERT INTO patient_doctor_assignments (patient_id, doctor_id, is_primary, assigned_by) VALUES ($1, $2, TRUE, $3)`,
    [patient.id, p.doctorId, p.authorUserId]
  );
  const { rows: dxRows } = await client.query(
    `INSERT INTO diagnosis_versions (patient_id, version_no, code, label, amendment_reason, authored_by)
     VALUES ($1, 1, $2, $3, 'Initial registration', $4) RETURNING id`,
    [patient.id, p.diagnosisCode, p.diagnosisLabel, p.authorUserId]
  );
  const { rows: planRows } = await client.query(
    `INSERT INTO treatment_plans
      (patient_id, diagnosis_version_id, indication, coil, protocol_pace, protocol_summary, planned_frequency, planned_session_count, regulatory_note, authored_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [patient.id, dxRows[0].id, p.diagnosisLabel, entry.coil, p.protocolPace, selected.summary, selected.frequency, selected.plannedSessions, selected.regulatory, p.authorUserId]
  );
  if (p.firstAppointmentAt) {
    await client.query(
      `INSERT INTO tms_sessions (treatment_plan_id, patient_id, session_number, planned_at, treating_doctor_id, coil_snapshot, protocol_snapshot, updated_by)
       VALUES ($1, $2, 1, $3, $4, $5, $6, $7)`,
      [planRows[0].id, patient.id, p.firstAppointmentAt, p.doctorId, entry.coil, selected.summary, p.authorUserId]
    );
  }
  return { patient, entry, selected };
}

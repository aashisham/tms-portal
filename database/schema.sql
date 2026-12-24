-- BrainsWay Deep TMS Clinical Patient Management Portal
-- PostgreSQL 16 Schema (Privacy-by-Design, Immutable Versioning, Append-Only Audit)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE user_role AS ENUM ('SUPER_ADMIN', 'DOCTOR', 'PATIENT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE session_status AS ENUM ('SCHEDULED', 'COMPLETED', 'POSTPONED', 'MISSED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE postponement_status AS ENUM ('PENDING', 'APPROVED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE alert_severity AS ENUM ('HIGH', 'CRITICAL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE alert_status AS ENUM ('OPEN', 'ACKNOWLEDGED', 'IN_REVIEW', 'ACTION_RECORDED', 'CLOSED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  login_id TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role user_role NOT NULL,
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_secret_enc TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS doctor_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
  full_name TEXT NOT NULL,
  medical_reg_no TEXT NOT NULL UNIQUE,
  specialization TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'Active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS patient_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID UNIQUE REFERENCES users(id) ON DELETE SET NULL,
  patient_public_id TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  dob DATE NOT NULL,
  gender TEXT,
  mobile TEXT NOT NULL,
  whatsapp TEXT NOT NULL,
  whatsapp_consent BOOLEAN NOT NULL DEFAULT FALSE,
  emergency_contact TEXT,
  emergency_consent BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'Active',
  portal_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  portal_toggle_reason TEXT,
  portal_toggled_by UUID REFERENCES users(id),
  portal_toggled_at TIMESTAMPTZ,
  enrolled_by UUID REFERENCES doctor_profiles(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS patient_doctor_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  doctor_id UUID NOT NULL REFERENCES doctor_profiles(id) ON DELETE RESTRICT,
  is_primary BOOLEAN NOT NULL DEFAULT TRUE,
  assigned_by UUID REFERENCES users(id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unassigned_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pda_active
  ON patient_doctor_assignments(patient_id, doctor_id)
  WHERE unassigned_at IS NULL;

CREATE TABLE IF NOT EXISTS diagnosis_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  version_no INTEGER NOT NULL,
  code_system TEXT NOT NULL DEFAULT 'ICD-10',
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  clinical_summary TEXT,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  amended_from_id UUID REFERENCES diagnosis_versions(id),
  amendment_reason TEXT NOT NULL,
  authored_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (patient_id, version_no)
);

CREATE TABLE IF NOT EXISTS treatment_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  diagnosis_version_id UUID REFERENCES diagnosis_versions(id),
  indication TEXT NOT NULL,
  coil TEXT NOT NULL CHECK (coil IN ('H1', 'H7', 'H4')),
  protocol_pace TEXT NOT NULL CHECK (protocol_pace IN ('normal', 'rapid')),
  protocol_summary TEXT NOT NULL,
  planned_frequency TEXT NOT NULL,
  planned_session_count INTEGER NOT NULL CHECK (planned_session_count > 0),
  regulatory_note TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  authored_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tms_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  treatment_plan_id UUID REFERENCES treatment_plans(id),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  session_number INTEGER NOT NULL,
  planned_at TIMESTAMPTZ,
  actual_at TIMESTAMPTZ,
  treating_doctor_id UUID REFERENCES doctor_profiles(id),
  coil_snapshot TEXT,
  protocol_snapshot TEXT NOT NULL,
  parameters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  pre_feedback TEXT,
  during_feedback TEXT,
  post_feedback TEXT,
  discomfort_score INTEGER CHECK (discomfort_score BETWEEN 0 AND 10),
  experience_rating INTEGER CHECK (experience_rating BETWEEN 1 AND 5),
  interventions TEXT,
  doctor_observations TEXT,
  status session_status NOT NULL DEFAULT 'SCHEDULED',
  next_appointment_at TIMESTAMPTZ,
  reminder_sent_at TIMESTAMPTZ,
  version_no INTEGER NOT NULL DEFAULT 1,
  updated_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS session_amendments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tms_session_id UUID NOT NULL REFERENCES tms_sessions(id) ON DELETE RESTRICT,
  prior_snapshot_json JSONB NOT NULL,
  amendment_reason TEXT NOT NULL,
  amended_by UUID NOT NULL REFERENCES users(id),
  amended_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS postponement_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tms_session_id UUID REFERENCES tms_sessions(id),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  original_date TEXT NOT NULL,
  preferred_date TEXT,
  reason TEXT NOT NULL,
  status postponement_status NOT NULL DEFAULT 'PENDING',
  reviewed_by UUID REFERENCES users(id),
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS adverse_effect_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  tms_session_id UUID REFERENCES tms_sessions(id),
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  description TEXT NOT NULL,
  doctor_review_status TEXT NOT NULL DEFAULT 'Pending review',
  doctor_note TEXT,
  reviewed_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS clinical_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  authored_by UUID NOT NULL REFERENCES users(id),
  note_text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rating_scales (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0',
  license_status TEXT NOT NULL,
  min_age INTEGER NOT NULL DEFAULT 18,
  max_age INTEGER NOT NULL DEFAULT 86,
  max_score INTEGER NOT NULL,
  description TEXT,
  scoring_code TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS assessment_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scale_id UUID NOT NULL REFERENCES rating_scales(id) ON DELETE RESTRICT,
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  assessment_type TEXT NOT NULL DEFAULT 'Interim',
  responses_json JSONB NOT NULL,
  total_score NUMERIC NOT NULL,
  max_score NUMERIC NOT NULL,
  severity_label TEXT,
  alert_triggered BOOLEAN NOT NULL DEFAULT FALSE,
  clinical_comments TEXT,
  administered_by UUID REFERENCES users(id),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS safety_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  assessment_submission_id UUID REFERENCES assessment_submissions(id),
  assigned_doctor_id UUID REFERENCES doctor_profiles(id),
  severity alert_severity NOT NULL DEFAULT 'CRITICAL',
  status alert_status NOT NULL DEFAULT 'OPEN',
  trigger_summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS safety_alert_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id UUID NOT NULL REFERENCES safety_alerts(id) ON DELETE RESTRICT,
  acted_by UUID NOT NULL REFERENCES users(id),
  clinical_notes TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  ip_hash TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT
);

CREATE TABLE IF NOT EXISTS message_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_public_id TEXT NOT NULL,
  template_name TEXT NOT NULL,
  status TEXT NOT NULL,
  provider_message_id TEXT,
  body_preview TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor_user_id UUID,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  detail TEXT NOT NULL,
  ip_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce immutability (append-only) on audit_logs
CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only and cannot be modified or deleted';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_no_update ON audit_logs;
CREATE TRIGGER trg_audit_no_update
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();

-- Block TRUNCATE as well (row-level triggers above do not fire on TRUNCATE)
DROP TRIGGER IF EXISTS trg_audit_no_truncate ON audit_logs;
CREATE TRIGGER trg_audit_no_truncate
  BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_audit_log_mutation();

-- A doctor can hold only one active assignment per patient (prevents duplicate rows in patient lists)
CREATE UNIQUE INDEX IF NOT EXISTS uq_pda_active_assignment
  ON patient_doctor_assignments(patient_id, doctor_id)
  WHERE unassigned_at IS NULL;

-- Indexes for the hot lookups used by the API
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pda_doctor ON patient_doctor_assignments(doctor_id) WHERE unassigned_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_dx_patient ON diagnosis_versions(patient_id, version_no DESC);
CREATE INDEX IF NOT EXISTS idx_plans_patient ON treatment_plans(patient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_patient ON tms_sessions(patient_id);
CREATE INDEX IF NOT EXISTS idx_alerts_doctor ON safety_alerts(assigned_doctor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_submissions_patient ON assessment_submissions(patient_id, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

-- Upgrades for databases created from an older schema.sql
ALTER TABLE tms_sessions ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_sessions_reminder_due ON tms_sessions(planned_at)
  WHERE status = 'SCHEDULED' AND reminder_sent_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ae_patient ON adverse_effect_reports(patient_id, created_at DESC);

-- Public "Book now" requests from the clinic website (not patients yet; a doctor confirms or declines)
CREATE TABLE IF NOT EXISTS booking_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference TEXT NOT NULL UNIQUE,
  service TEXT NOT NULL,
  preferred_start TIMESTAMPTZ NOT NULL,
  full_name TEXT NOT NULL,
  dob DATE NOT NULL,
  phone TEXT NOT NULL,
  whatsapp TEXT NOT NULL,
  email TEXT,
  notes TEXT,
  contact_consent BOOLEAN NOT NULL,
  whatsapp_consent BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CONFIRMED', 'DECLINED', 'CANCELLED')),
  source_origin TEXT,
  ip_hash TEXT,
  handled_by UUID REFERENCES users(id),
  handled_at TIMESTAMPTZ,
  handled_note TEXT,
  patient_id UUID REFERENCES patient_accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_booking_pending_slot ON booking_requests(preferred_start) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_booking_status ON booking_requests(status, created_at DESC);

-- Online booking settings edited by the admin (single row). Until an admin saves,
-- the API uses the BOOKING_* values from .env.
CREATE TABLE IF NOT EXISTS booking_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  settings JSONB NOT NULL,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- Screening tools. An admin adds each tool as a JSON definition (questions, scoring,
-- interpretation bands). Definitions are data and are never executed.
-- Every edit adds a new version; a patient's answers always stay linked to the version they saw.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS screening_tools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  -- FALSE = doctors cannot send it. New tools start switched off until an admin turns them on.
  is_available BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS screening_tool_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tool_id UUID NOT NULL REFERENCES screening_tools(id) ON DELETE RESTRICT,
  version_no INTEGER NOT NULL,
  definition JSONB NOT NULL,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tool_id, version_no)
);

-- One row each time a treating doctor sends a tool to a patient. The patient sees nothing before
-- this row exists, and sees no result until released_at is set by the doctor.
CREATE TABLE IF NOT EXISTS screening_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patient_accounts(id) ON DELETE RESTRICT,
  tool_id UUID NOT NULL REFERENCES screening_tools(id) ON DELETE RESTRICT,
  tool_version_id UUID NOT NULL REFERENCES screening_tool_versions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'ASSIGNED' CHECK (status IN ('ASSIGNED', 'SUBMITTED', 'REVIEWED', 'WITHDRAWN')),
  assigned_by UUID NOT NULL REFERENCES users(id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  due_date DATE,
  note_to_patient TEXT,
  answers_json JSONB,
  result_json JSONB,
  submitted_at TIMESTAMPTZ,
  reviewed_by UUID REFERENCES users(id),
  reviewed_at TIMESTAMPTZ,
  clinician_note TEXT,
  released_at TIMESTAMPTZ,
  share_score BOOLEAN NOT NULL DEFAULT FALSE,
  patient_message TEXT,
  CHECK (released_at IS NULL OR (status = 'REVIEWED' AND patient_message IS NOT NULL)),
  CHECK (status NOT IN ('SUBMITTED', 'REVIEWED') OR (answers_json IS NOT NULL AND result_json IS NOT NULL))
);
-- The same tool cannot be waiting twice for one patient.
CREATE UNIQUE INDEX IF NOT EXISTS uq_screening_open ON screening_assignments(patient_id, tool_id) WHERE status = 'ASSIGNED';
CREATE INDEX IF NOT EXISTS idx_screening_patient ON screening_assignments(patient_id, assigned_at DESC);
CREATE INDEX IF NOT EXISTS idx_screening_waiting ON screening_assignments(submitted_at) WHERE status = 'SUBMITTED';

-- One-time sign-in codes (hashed) and the counters that limit how often they are requested.
CREATE TABLE IF NOT EXISTS otp_codes (
  patient_public_id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS request_counters (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

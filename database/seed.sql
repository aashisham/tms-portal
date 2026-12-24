-- Synthetic seed data for local testing ONLY. NEVER use in production.
-- Seeded accounts have PLACEHOLDER password hashes and cannot sign in until a password is set:
--   docker compose exec -e NEW_PASSWORD='<12+ chars>' backend node dist/scripts/set-password.js admin@clinic-demo.test

INSERT INTO users (id, login_id, password_hash, role, mfa_enabled)
VALUES
  ('00000000-0000-0000-0000-000000000001', 'admin@clinic-demo.test', '$argon2id$demo_reset_via_cli', 'SUPER_ADMIN', TRUE),
  ('00000000-0000-0000-0000-000000000011', 'a.sharma@clinic-demo.test', '$argon2id$demo_reset_via_cli', 'DOCTOR', TRUE),
  ('00000000-0000-0000-0000-000000000012', 's.gurung@clinic-demo.test', '$argon2id$demo_reset_via_cli', 'DOCTOR', TRUE),
  ('00000000-0000-0000-0000-000000000013', 'p.thapa@clinic-demo.test', '$argon2id$demo_reset_via_cli', 'DOCTOR', TRUE)
ON CONFLICT (login_id) DO NOTHING;

INSERT INTO doctor_profiles (id, user_id, full_name, medical_reg_no, specialization, email, phone)
VALUES
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000011', 'Dr. Ananya Sharma', 'NMC-14822', 'Senior Psychiatrist', 'a.sharma@clinic-demo.test', '+977-9800000101'),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000012', 'Dr. Sanjay Gurung', 'NMC-16204', 'Consultant Psychiatrist', 's.gurung@clinic-demo.test', '+977-9800000102'),
  ('10000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000013', 'Dr. Priya Thapa', 'NMC-17915', 'Deep TMS Specialist', 'p.thapa@clinic-demo.test', '+977-9800000103')
ON CONFLICT (medical_reg_no) DO NOTHING;

INSERT INTO rating_scales (code, name, version, license_status, min_age, max_age, max_score, description, scoring_code)
VALUES
  (
    'MOOD_DEMO',
    'Mood Severity Scale (Synthetic BDI-II Placeholder)',
    '1.0',
    'Placeholder (no copyrighted items)',
    18, 86, 63,
    'Custom executable scoring function demonstrating baseline-to-follow-up summation and safety flagging.',
    $$const items = Array.isArray(responses.items) ? responses.items : [];
const totalScore = items.reduce((sum, v) => sum + (Number(v) || 0), 0);
const maxScore = 63;
let severityLabel = 'Minimal';
if (totalScore >= 29) severityLabel = 'Severe';
else if (totalScore >= 20) severityLabel = 'Moderate';
else if (totalScore >= 14) severityLabel = 'Mild';
const alertTriggered = Boolean(responses.distressFlag) || totalScore >= 35;
return { totalScore, maxScore, severityLabel, alertTriggered };$$
  ),
  (
    'BRIEF_DEP',
    'Brief Depression Check (PHQ-9-Style Scoring)',
    '1.0',
    'Public-domain structure',
    18, 86, 27,
    'Sums 9 items (0-3 each). Flags high-priority clinical review when item 9 or total threshold is reached.',
    $$const items = Array.isArray(responses.items) ? responses.items : [];
const totalScore = items.reduce((sum, v) => sum + Math.max(0, Math.min(3, Number(v) || 0)), 0);
const item9 = Number(items[8]) || 0;
let severityLabel = 'Minimal';
if (totalScore >= 20) severityLabel = 'Severe';
else if (totalScore >= 15) severityLabel = 'Moderately severe';
else if (totalScore >= 10) severityLabel = 'Moderate';
else if (totalScore >= 5) severityLabel = 'Mild';
const alertTriggered = Boolean(responses.distressFlag) || item9 >= 1 || totalScore >= 20;
return { totalScore, maxScore: 27, severityLabel, alertTriggered };$$
  ),
  (
    'SELF_CHECKIN',
    'Patient Self Check-in (Portal)',
    '1.0',
    'Clinic-authored (no licensed items)',
    18, 86, 63,
    'Used by the patient portal check-in form: mood 0-10, discomfort 0-10, distress flag.',
    $$const mood = Math.max(0, Math.min(10, Number(responses.mood) || 0));
const discomfort = Math.max(0, Math.min(10, Number(responses.discomfort) || 0));
const totalScore = Math.min(63, mood * 6 + Math.floor(discomfort / 2));
let severityLabel = 'Minimal';
if (totalScore >= 29) severityLabel = 'Severe';
else if (totalScore >= 20) severityLabel = 'Moderate';
else if (totalScore >= 14) severityLabel = 'Mild';
const alertTriggered = Boolean(responses.distressFlag);
return { totalScore, maxScore: 63, severityLabel, alertTriggered };$$
  )
ON CONFLICT (code) DO NOTHING;

INSERT INTO audit_logs (actor_name, actor_role, action, resource_type, resource_id, detail)
VALUES ('SYSTEM', 'SYSTEM', 'DATABASE_INITIALIZED', 'SYSTEM', 'CORE', 'Synthetic seed data installed. No real patient records.');

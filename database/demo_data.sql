-- OPTIONAL synthetic demo patients for local testing. NEVER load this into production.
-- Mounted by docker-compose as 03_demo_data.sql; remove that line from docker-compose.yml for real deployments.
-- Patients activate their portal with their Patient ID via "activate portal" on the sign-in page;
-- in development the WhatsApp code is printed in the backend log (docker compose logs backend).

DO $$
DECLARE
  dr_sharma CONSTANT UUID := '10000000-0000-0000-0000-000000000001';
  dr_gurung CONSTANT UUID := '10000000-0000-0000-0000-000000000002';
  u_sharma  CONSTANT UUID := '00000000-0000-0000-0000-000000000011';
  u_gurung  CONSTANT UUID := '00000000-0000-0000-0000-000000000012';
  p1 UUID; p2 UUID; p3 UUID; p4 UUID; dx UUID; plan UUID; sub UUID; nxt UUID;
  mood UUID := (SELECT id FROM rating_scales WHERE code = 'MOOD_DEMO');
  i INT;
BEGIN
  IF EXISTS (SELECT 1 FROM patient_accounts WHERE patient_public_id = 'PT-8A4C-9E2D') THEN RETURN; END IF;

  -- Patient 1: MDD, H1 normal, Dr Sharma, 18 sessions done, postponement pending
  INSERT INTO patient_accounts (patient_public_id, full_name, dob, gender, mobile, whatsapp, whatsapp_consent, emergency_contact, emergency_consent, enrolled_by)
  VALUES ('PT-8A4C-9E2D', 'Maya Rai (Synthetic)', '1991-04-12', 'Female', '+977-9800001101', '+977-9800001101', TRUE, 'Sunita Rai (+977-9800001199)', TRUE, dr_sharma) RETURNING id INTO p1;
  INSERT INTO patient_doctor_assignments (patient_id, doctor_id, is_primary, assigned_by) VALUES (p1, dr_sharma, TRUE, u_sharma);
  INSERT INTO diagnosis_versions (patient_id, version_no, code, label, amendment_reason, authored_by)
  VALUES (p1, 1, 'F33.1', 'Major Depressive Disorder, Recurrent (Synthetic)', 'Initial psychiatric assessment', u_sharma) RETURNING id INTO dx;
  INSERT INTO treatment_plans (patient_id, diagnosis_version_id, indication, coil, protocol_pace, protocol_summary, planned_frequency, planned_session_count, regulatory_note, authored_by)
  VALUES (p1, dx, 'Major Depressive Disorder (MDD)', 'H1', 'normal', 'H1 Coil — Standard HF, 18 Hz, 120% MT, 1,980 pulses', '1 session/day x 5 days/week (6 weeks)', 30, 'FDA-cleared standard protocol', u_sharma) RETURNING id INTO plan;
  FOR i IN 1..18 LOOP
    INSERT INTO tms_sessions (treatment_plan_id, patient_id, session_number, planned_at, actual_at, treating_doctor_id, coil_snapshot, protocol_snapshot, parameters_json, discomfort_score, doctor_observations, status, updated_by)
    VALUES (plan, p1, i, NOW() - ((19 - i) || ' days')::interval, NOW() - ((19 - i) || ' days')::interval, dr_sharma, 'H1', 'H1 Coil — 18 Hz',
            '{"params":"120% MT, 1980 pulses"}', GREATEST(0, 4 - i / 5), 'Tolerated well.', 'COMPLETED', u_sharma);
  END LOOP;
  INSERT INTO tms_sessions (treatment_plan_id, patient_id, session_number, planned_at, treating_doctor_id, coil_snapshot, protocol_snapshot, updated_by)
  VALUES (plan, p1, 19, date_trunc('day', NOW()) + INTERVAL '1 day 10 hours', dr_sharma, 'H1', 'H1 Coil — 18 Hz', u_sharma) RETURNING id INTO nxt;
  INSERT INTO assessment_submissions (scale_id, patient_id, assessment_type, responses_json, total_score, max_score, severity_label, completed_at, administered_by)
  VALUES (mood, p1, 'Baseline', '{}', 32, 63, 'Severe', NOW() - INTERVAL '40 days', u_sharma),
         (mood, p1, 'Interim (Wk 2)', '{}', 27, 63, 'Moderate', NOW() - INTERVAL '26 days', u_sharma),
         (mood, p1, 'Interim (Wk 4)', '{}', 21, 63, 'Moderate', NOW() - INTERVAL '12 days', u_sharma),
         (mood, p1, 'Interim (Wk 6)', '{}', 16, 63, 'Mild', NOW() - INTERVAL '2 days', u_sharma);
  INSERT INTO clinical_notes (patient_id, authored_by, note_text)
  VALUES (p1, u_sharma, 'Noticeable improvement in morning routine. Continue H1 protocol and reassess at session 20.');
  INSERT INTO adverse_effect_reports (patient_id, category, severity, description, created_at)
  VALUES (p1, 'Scalp discomfort', 'Mild', 'Mild tingling on the left forehead during stimulation, gone after 15 minutes.', NOW() - INTERVAL '3 days');
  INSERT INTO postponement_requests (tms_session_id, patient_id, original_date, preferred_date, reason)
  VALUES (nxt, p1, to_char(date_trunc('day', NOW()) + INTERVAL '1 day 10 hours', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          to_char(date_trunc('day', NOW()) + INTERVAL '2 days', 'YYYY-MM-DD') || ' 10:30', 'Family travel conflict in the morning.');

  -- Patient 2: OCD, H7, Dr Sharma, open critical alert
  INSERT INTO patient_accounts (patient_public_id, full_name, dob, gender, mobile, whatsapp, whatsapp_consent, enrolled_by)
  VALUES ('PT-3B9F-4D7A', 'Rohan Tamang (Synthetic)', '1988-09-23', 'Male', '+977-9800002201', '+977-9800002201', TRUE, dr_sharma) RETURNING id INTO p2;
  INSERT INTO patient_doctor_assignments (patient_id, doctor_id, is_primary, assigned_by) VALUES (p2, dr_sharma, TRUE, u_sharma);
  INSERT INTO diagnosis_versions (patient_id, version_no, code, label, amendment_reason, authored_by)
  VALUES (p2, 1, 'F42.2', 'Obsessive-Compulsive Disorder, Mixed (Synthetic)', 'Initial evaluation', u_sharma) RETURNING id INTO dx;
  INSERT INTO treatment_plans (patient_id, diagnosis_version_id, indication, coil, protocol_pace, protocol_summary, planned_frequency, planned_session_count, regulatory_note, authored_by)
  VALUES (p2, dx, 'Obsessive-Compulsive Disorder (OCD)', 'H7', 'normal', 'H7 Coil — Standard HF, 20 Hz, 100% MT, 2,000 pulses (+ provocation)', '1 session/day x 5 days/week (with symptom provocation)', 29, 'FDA-cleared standard protocol', u_sharma) RETURNING id INTO plan;
  INSERT INTO tms_sessions (treatment_plan_id, patient_id, session_number, planned_at, treating_doctor_id, coil_snapshot, protocol_snapshot, updated_by)
  VALUES (plan, p2, 1, date_trunc('day', NOW()) + INTERVAL '1 day 11 hours 30 minutes', dr_sharma, 'H7', 'H7 Coil — 20 Hz', u_sharma);
  INSERT INTO assessment_submissions (scale_id, patient_id, assessment_type, responses_json, total_score, max_score, severity_label, alert_triggered, completed_at, administered_by)
  VALUES (mood, p2, 'Interim (Wk 3)', '{"distressFlag":true}', 29, 63, 'Severe', TRUE, NOW() - INTERVAL '1 day', u_sharma) RETURNING id INTO sub;
  INSERT INTO safety_alerts (patient_id, assessment_submission_id, assigned_doctor_id, severity, trigger_summary)
  VALUES (p2, sub, dr_sharma, 'CRITICAL', 'Elevated distress indicator reported on interim questionnaire (synthetic test event).');

  -- Patient 3: Dr Gurung only (tests that Dr Sharma cannot see it)
  INSERT INTO patient_accounts (patient_public_id, full_name, dob, gender, mobile, whatsapp, whatsapp_consent, enrolled_by)
  VALUES ('PT-2C7E-8F5B', 'Sita Adhikari (Synthetic)', '1979-02-05', 'Female', '+977-9800003301', '+977-9800003301', TRUE, dr_gurung) RETURNING id INTO p3;
  INSERT INTO patient_doctor_assignments (patient_id, doctor_id, is_primary, assigned_by) VALUES (p3, dr_gurung, TRUE, u_gurung);
  INSERT INTO diagnosis_versions (patient_id, version_no, code, label, amendment_reason, authored_by)
  VALUES (p3, 1, 'F32.1', 'MDD with Anxious Distress (Synthetic)', 'Initial evaluation', u_gurung) RETURNING id INTO dx;
  INSERT INTO treatment_plans (patient_id, diagnosis_version_id, indication, coil, protocol_pace, protocol_summary, planned_frequency, planned_session_count, regulatory_note, authored_by)
  VALUES (p3, dx, 'Anxious Depression', 'H1', 'normal', 'H1 Coil — Standard HF, 18 Hz, 120% MT, 1,980 pulses', '1 session/day x 5 days/week (6 weeks)', 30, 'FDA-cleared standard protocol', u_gurung);

  -- Patient 4: portal access OFF
  INSERT INTO patient_accounts (patient_public_id, full_name, dob, gender, mobile, whatsapp, whatsapp_consent, enrolled_by, portal_enabled, portal_toggle_reason, portal_toggled_by, portal_toggled_at, status)
  VALUES ('PT-6D2A-1C9E', 'Bikash Shrestha (Synthetic)', '1995-07-30', 'Male', '+977-9800004401', '+977-9800004401', FALSE, dr_sharma, FALSE,
          'Temporary pause during clinical reassessment', u_sharma, NOW() - INTERVAL '6 days', 'Paused') RETURNING id INTO p4;
  INSERT INTO patient_doctor_assignments (patient_id, doctor_id, is_primary, assigned_by) VALUES (p4, dr_sharma, TRUE, u_sharma);
  INSERT INTO diagnosis_versions (patient_id, version_no, code, label, amendment_reason, authored_by)
  VALUES (p4, 1, 'F32.2', 'Major Depressive Disorder, Single Episode (Synthetic)', 'Initial intake', u_sharma) RETURNING id INTO dx;
  INSERT INTO treatment_plans (patient_id, diagnosis_version_id, indication, coil, protocol_pace, protocol_summary, planned_frequency, planned_session_count, regulatory_note, authored_by)
  VALUES (p4, dx, 'Major Depressive Disorder (MDD)', 'H1', 'rapid', 'H1 Coil — Accelerated iTBS, 5 sessions/day (6 days / 2 wks), then 2/wk x 4 wks', '5 sessions/day (6 days within 2 wks) + 2 sessions 1 day/wk x 4 wks', 38, 'FDA-cleared Sep 2025 (adult MDD)', u_sharma);
END $$;

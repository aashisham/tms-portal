-- Starting data for a real installation: no demo accounts, patients or placeholder scales.
-- The patient portal's check-in form needs this scale to exist.
INSERT INTO rating_scales (code, name, version, license_status, min_age, max_age, max_score, description, scoring_code)
VALUES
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

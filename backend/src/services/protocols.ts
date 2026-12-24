export type CoilType = 'H1' | 'H7' | 'H4';
export type ProtocolPace = 'normal' | 'rapid';

export interface ProtocolConfig {
  coil: CoilType;
  coilName: string;
  depth: string;
  normal: { summary: string; frequency: string; plannedSessions: number; regulatory: string };
  rapid: { summary: string; frequency: string; plannedSessions: number; regulatory: string };
  keywords: string[];
}

export const TMS_COIL_PROTOCOLS: ProtocolConfig[] = [
  {
    coil: 'H1',
    coilName: 'H1 Coil (Left DLPFC / Bilateral PFC)',
    depth: '1.8 cm subdural',
    keywords: ['major depressive', 'mdd', 'depression', 'anxious', 'late-life', 'f32', 'f33'],
    normal: {
      summary: 'H1 Coil — Standard HF, 18 Hz, 120% MT, 1,980 pulses',
      frequency: '1 session/day x 5 days/week (6 weeks)',
      plannedSessions: 30,
      regulatory: 'FDA-cleared standard protocol',
    },
    rapid: {
      summary: 'H1 Coil — Accelerated iTBS, 5 sessions/day (6 days / 2 wks), then 2/wk x 4 wks',
      frequency: '5 sessions/day (6 days within 2 wks) + 2 sessions 1 day/wk x 4 wks',
      plannedSessions: 38,
      regulatory: 'FDA-cleared Sep 2025 (adult MDD)',
    },
  },
  {
    coil: 'H7',
    coilName: 'H7 Coil (Medial PFC / Anterior Cingulate Cortex)',
    depth: '3.0 cm subdural',
    keywords: ['ocd', 'obsessive', 'compulsive', 'f42'],
    normal: {
      summary: 'H7 Coil — Standard HF, 20 Hz, 100% MT, 2,000 pulses (+ provocation)',
      frequency: '1 session/day x 5 days/week (with symptom provocation)',
      plannedSessions: 29,
      regulatory: 'FDA-cleared standard protocol',
    },
    rapid: {
      summary: 'H7 Coil — Rapid 2-3 sessions/day, 20 Hz, 100% MT (+ provocation)',
      frequency: '2-3 sessions/day with inter-session interval (clinician approval)',
      plannedSessions: 29,
      regulatory: 'Clinician-directed schedule (non-standard)',
    },
  },
  {
    coil: 'H4',
    coilName: 'H4 Coil (Bilateral Lateral PFC / Insula)',
    depth: '1.5 cm subdural',
    keywords: ['smoking', 'nicotine', 'tobacco', 'f17'],
    normal: {
      summary: 'H4 Coil — Standard HF, 10 Hz, 120% MT (+ cue-induced craving)',
      frequency: '5 days/week for 3 wks, then 1/wk for 3 wks',
      plannedSessions: 18,
      regulatory: 'FDA-cleared standard protocol',
    },
    rapid: {
      summary: 'H4 Coil — Rapid 2 sessions/day, 10 Hz, 120% MT (+ cue exposure)',
      frequency: '2 sessions/day over condensed schedule (clinician approval)',
      plannedSessions: 18,
      regulatory: 'Clinician-directed schedule (non-standard)',
    },
  },
];

export function selectProtocolForDiagnosis(diagnosisText: string, pace: ProtocolPace = 'normal') {
  const s = (diagnosisText || '').toLowerCase();
  // Check the specific indications (OCD -> H7, smoking -> H4) before the broad
  // depression keywords, otherwise "OCD with comorbid depression" would pick H1.
  const byPriority = (['H7', 'H4', 'H1'] as CoilType[])
    .map((c) => TMS_COIL_PROTOCOLS.find((cfg) => cfg.coil === c)!)
    .filter(Boolean);
  const entry =
    byPriority.find((cfg) => cfg.keywords.some((k) => s.includes(k))) ||
    TMS_COIL_PROTOCOLS[0];
  return { entry, selected: entry[pace] };
}

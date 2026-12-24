/**
 * Ready-made definitions an admin can start from. They are not added to the clinic until an admin
 * saves them. Interpretation wording is a starting point and needs the clinic's own sign-off.
 */
const FREQUENCY = [
  { label: 'Not at all', value: 0 },
  { label: 'Several days', value: 1 },
  { label: 'More than half the days', value: 2 },
  { label: 'Nearly every day', value: 3 },
];
const DIFFICULTY = [
  { label: 'Not difficult at all', value: 0 },
  { label: 'Somewhat difficult', value: 1 },
  { label: 'Very difficult', value: 2 },
  { label: 'Extremely difficult', value: 3 },
];
const LICENSE = 'Developed by Drs. Spitzer, Williams, Kroenke and colleagues with a grant from Pfizer Inc. No permission required to reproduce, translate, display or distribute.';
const INSTRUCTIONS = 'Over the last 2 weeks, how often have you been bothered by any of the following problems?';
const DIFFICULTY_TEXT = 'If you checked off any problems, how difficult have these problems made it for you to do your work, take care of things at home, or get along with other people?';

export const SCREENING_TEMPLATES = [
  {
    label: 'PHQ-9 (depression)',
    definition: {
      code: 'PHQ9',
      name: 'Patient Health Questionnaire (PHQ-9)',
      description: 'Nine-item depression severity measure for adults.',
      license: LICENSE,
      instructions: INSTRUCTIONS,
      options: FREQUENCY,
      questions: [
        { id: 'q1', text: 'Little interest or pleasure in doing things' },
        { id: 'q2', text: 'Feeling down, depressed, or hopeless' },
        { id: 'q3', text: 'Trouble falling or staying asleep, or sleeping too much' },
        { id: 'q4', text: 'Feeling tired or having little energy' },
        { id: 'q5', text: 'Poor appetite or overeating' },
        { id: 'q6', text: 'Feeling bad about yourself, or that you are a failure or have let yourself or your family down' },
        { id: 'q7', text: 'Trouble concentrating on things, such as reading the newspaper or watching television' },
        { id: 'q8', text: 'Moving or speaking so slowly that other people could have noticed? Or the opposite, being so fidgety or restless that you have been moving around a lot more than usual' },
        { id: 'q9', text: 'Thoughts that you would be better off dead or of hurting yourself in some way' },
        { id: 'difficulty', text: DIFFICULTY_TEXT, options: DIFFICULTY, scored: false, required: false },
      ],
      bands: [
        { min: 0, max: 4, label: 'None to minimal', clinician: 'Minimal depressive symptoms. Interpret alongside the clinical interview.', patient: 'Your answers suggest few or no symptoms of low mood over the last two weeks.' },
        { min: 5, max: 9, label: 'Mild', clinician: 'Mild depressive symptoms. Consider watchful waiting and repeating at follow-up.', patient: 'Your answers suggest some mild symptoms of low mood. We will keep an eye on this together.' },
        { min: 10, max: 14, label: 'Moderate', clinician: 'Moderate depressive symptoms. A score of 10 or more is the usual cut-off for further assessment. Review the treatment plan.', patient: 'Your answers suggest a moderate level of low-mood symptoms. We will talk about what may help at your next visit.' },
        { min: 15, max: 19, label: 'Moderately severe', clinician: 'Moderately severe depressive symptoms. Active treatment is usually indicated. Review response to the current plan.', patient: 'Your answers suggest that low mood is affecting you quite a lot at the moment. We will go through this with you and review your treatment.' },
        { min: 20, max: 27, label: 'Severe', clinician: 'Severe depressive symptoms. Prompt clinical review, including risk assessment, is advised.', patient: 'Your answers suggest that things have been very hard lately. Your doctor would like to talk with you soon about the next steps.' },
      ],
      alerts: [
        { question: 'q9', atLeast: 1, severity: 'CRITICAL', message: 'PHQ-9 item 9 (thoughts of death or self-harm) was answered above "Not at all". Clinician risk assessment required.' },
        { total: true, atLeast: 20, severity: 'HIGH', message: 'PHQ-9 total is in the severe range.' },
      ],
    },
  },
  {
    label: 'GAD-7 (anxiety)',
    definition: {
      code: 'GAD7',
      name: 'Generalised Anxiety Disorder scale (GAD-7)',
      description: 'Seven-item anxiety severity measure for adults.',
      license: LICENSE,
      instructions: INSTRUCTIONS,
      options: FREQUENCY,
      questions: [
        { id: 'q1', text: 'Feeling nervous, anxious, or on edge' },
        { id: 'q2', text: 'Not being able to stop or control worrying' },
        { id: 'q3', text: 'Worrying too much about different things' },
        { id: 'q4', text: 'Trouble relaxing' },
        { id: 'q5', text: 'Being so restless that it is hard to sit still' },
        { id: 'q6', text: 'Becoming easily annoyed or irritable' },
        { id: 'q7', text: 'Feeling afraid, as if something awful might happen' },
        { id: 'difficulty', text: DIFFICULTY_TEXT, options: DIFFICULTY, scored: false, required: false },
      ],
      bands: [
        { min: 0, max: 4, label: 'Minimal', clinician: 'Minimal anxiety symptoms. Interpret alongside the clinical interview.', patient: 'Your answers suggest few or no symptoms of anxiety over the last two weeks.' },
        { min: 5, max: 9, label: 'Mild', clinician: 'Mild anxiety symptoms. Monitor and repeat at follow-up.', patient: 'Your answers suggest some mild anxiety. We will keep an eye on this together.' },
        { min: 10, max: 14, label: 'Moderate', clinician: 'Moderate anxiety symptoms. A score of 10 or more is the usual cut-off for further assessment.', patient: 'Your answers suggest a moderate level of anxiety. We will talk about what may help at your next visit.' },
        { min: 15, max: 21, label: 'Severe', clinician: 'Severe anxiety symptoms. Active treatment is usually indicated. Review the current plan.', patient: 'Your answers suggest that anxiety is affecting you a lot at the moment. We will go through this with you and review your treatment.' },
      ],
      alerts: [],
    },
  },
];

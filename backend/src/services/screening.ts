import { z } from 'zod';

/**
 * Screening tools are described by a JSON definition: questions, answer options with scores,
 * interpretation bands and safety rules. The definition is validated and then interpreted by the
 * fixed code below. Nothing an admin types is ever executed, unlike the rating-scale scoring code,
 * so there is no sandbox to escape from.
 */

const text = (max: number) => z.string().trim().min(1).max(max);
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,29}$/, 'Use a short id such as q1 (letters, digits and _)');
const score = z.number().int().min(-1000).max(1000);

const optionSchema = z.strictObject({ label: text(200), value: score });
const bandSchema = z.strictObject({
  min: z.number().int(),
  max: z.number().int(),
  label: text(80),
  // Shown to the doctor only.
  clinician: text(1000),
  // Suggested wording for the patient. The doctor can change it before sharing.
  patient: text(1000),
});
const subscaleBandSchema = bandSchema.pick({ min: true, max: true, label: true }).strict();

export const screeningDefinitionSchema = z
  .strictObject({
    code: z.string().trim().regex(/^[A-Za-z0-9_-]{2,40}$/, 'Use 2-40 letters, digits, _ or -').transform((v) => v.toUpperCase()),
    name: text(150),
    description: z.string().trim().max(1000).default(''),
    license: text(300),
    instructions: z.string().trim().max(1000).default(''),
    options: z.array(optionSchema).min(2).max(12).optional(),
    questions: z
      .array(
        z.strictObject({
          id,
          text: text(600),
          type: z.enum(['choice', 'text']).default('choice'),
          options: z.array(optionSchema).min(2).max(12).optional(),
          scored: z.boolean().default(true),
          required: z.boolean().default(true),
        })
      )
      .min(1)
      .max(100),
    multiplier: z.number().int().min(1).max(100).default(1),
    bands: z.array(bandSchema).min(1).max(12),
    subscales: z
      .array(z.strictObject({ id, name: text(100), questions: z.array(id).min(1).max(100), bands: z.array(subscaleBandSchema).min(1).max(12).optional() }))
      .max(12)
      .default([]),
    alerts: z
      .array(
        z.strictObject({
          question: id.optional(),
          total: z.literal(true).optional(),
          atLeast: z.number().int(),
          severity: z.enum(['HIGH', 'CRITICAL']),
          message: text(300),
        })
      )
      .max(20)
      .default([]),
  })
  .superRefine((d, ctx) => {
    const bad = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const byId = new Map(d.questions.map((q) => [q.id, q]));
    d.questions.forEach((q, i) => {
      if (d.questions.findIndex((x) => x.id === q.id) !== i) bad(['questions', i, 'id'], `"${q.id}" is used twice`);
      if (q.type === 'text') {
        if (q.scored) bad(['questions', i, 'scored'], 'A text question cannot be scored; add "scored": false');
        if (q.options) bad(['questions', i, 'options'], 'A text question has no options');
      } else if (!q.options && !d.options) {
        bad(['questions', i, 'options'], 'Add options here, or shared "options" for the whole tool');
      }
      // An unanswered scored question would silently lower the total.
      if (q.scored && !q.required) bad(['questions', i, 'required'], 'Only questions with "scored": false can be optional');
    });
    if (ctx.issues.length) return;
    if (!d.questions.some((q) => q.scored)) return bad(['questions'], 'At least one question must be scored');

    checkBands(d.bands, scoreRange(d, d.questions.filter((q) => q.scored)), (i, m) => bad(i === null ? ['bands'] : ['bands', i], m));
    d.subscales.forEach((s, i) => {
      if (d.subscales.findIndex((x) => x.id === s.id) !== i) bad(['subscales', i, 'id'], `"${s.id}" is used twice`);
      if (new Set(s.questions).size !== s.questions.length) return bad(['subscales', i, 'questions'], 'A question is listed twice');
      const unknown = s.questions.filter((q) => !byId.get(q)?.scored);
      if (unknown.length) return bad(['subscales', i, 'questions'], `Not a scored question: ${unknown.join(', ')}`);
      if (s.bands) {
        checkBands(s.bands, scoreRange(d, s.questions.map((q) => byId.get(q)!)), (b, m) =>
          bad(b === null ? ['subscales', i, 'bands'] : ['subscales', i, 'bands', b], m));
      }
    });
    d.alerts.forEach((a, i) => {
      if (Boolean(a.question) === Boolean(a.total)) return bad(['alerts', i], 'Use either "question": "q9" or "total": true');
      let max: number;
      if (a.question) {
        const q = byId.get(a.question);
        if (!q || q.type !== 'choice') return bad(['alerts', i, 'question'], `"${a.question}" is not a multiple-choice question`);
        max = Math.max(...optionsOf(d, q).map((o) => o.value));
      } else {
        max = scoreRange(d, d.questions.filter((q) => q.scored)).max;
      }
      // A rule that can never fire is a safety problem, not a style problem.
      if (a.atLeast > max) bad(['alerts', i, 'atLeast'], `Can never happen: the highest possible value is ${max}`);
    });
  });

export type ScreeningDefinition = z.output<typeof screeningDefinitionSchema>;
type Question = ScreeningDefinition['questions'][number];

/** Loose shape shared by zod's partially parsed value and the final definition. */
type OptionSource = { options?: { label: string; value: number }[] };

function optionsOf(d: OptionSource, q: OptionSource) {
  return q.options || d.options || [];
}

function scoreRange(d: OptionSource & { multiplier: number }, questions: OptionSource[]) {
  let min = 0;
  let max = 0;
  for (const q of questions) {
    const values = optionsOf(d, q).map((o) => o.value);
    min += Math.min(...values);
    max += Math.max(...values);
  }
  return { min: min * d.multiplier, max: max * d.multiplier };
}

/** Bands must cover every possible score exactly once, so no result is ever left uninterpreted. */
function checkBands(
  bands: { min: number; max: number }[],
  range: { min: number; max: number },
  bad: (index: number | null, message: string) => void
) {
  let next = range.min;
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    if (b.max < b.min) return bad(i, 'max is lower than min');
    if (b.min !== next) return bad(i, `Should start at ${next}. Bands go in order and cover every score from ${range.min} to ${range.max} with no gaps or overlaps`);
    next = b.max + 1;
  }
  if (next !== range.max + 1) bad(null, `Bands end at ${next - 1} but scores go from ${range.min} to ${range.max}`);
}

export function definitionRange(d: ScreeningDefinition) {
  return scoreRange(d, d.questions.filter((q) => q.scored));
}

/** Answers use the position of the chosen option (0 = first), or a string for text questions. */
export const answersSchema = z.record(z.string().max(30), z.union([z.number().int().min(0).max(11), z.string().max(2000)]));
export type Answers = z.output<typeof answersSchema>;

export class AnswerError extends Error {
  status = 400;
}

export interface ScreeningResult {
  total: number;
  min: number;
  max: number;
  band: { label: string; clinician: string; patient: string };
  subscales: { id: string; name: string; score: number; min: number; max: number; label: string | null }[];
  alerts: { severity: 'HIGH' | 'CRITICAL'; message: string }[];
}

/** Checks the answers against the definition and scores them. Returns only recognised answers. */
export function scoreScreening(d: ScreeningDefinition, raw: Answers): { answers: Answers; result: ScreeningResult } {
  const answers: Answers = {};
  const values = new Map<string, number>();
  d.questions.forEach((q: Question, i) => {
    const a = Object.prototype.hasOwnProperty.call(raw, q.id) ? raw[q.id] : undefined;
    const blank = a === undefined || (typeof a === 'string' && !a.trim());
    if (blank) {
      if (q.required) throw new AnswerError(`Please answer question ${i + 1}`);
      return;
    }
    if (q.type === 'text') {
      if (typeof a !== 'string') throw new AnswerError(`Question ${i + 1} needs a written answer`);
      answers[q.id] = a.trim();
      return;
    }
    const option = typeof a === 'number' ? optionsOf(d, q)[a] : undefined;
    if (!option) throw new AnswerError(`Question ${i + 1} has an answer that is not one of its options`);
    answers[q.id] = a;
    values.set(q.id, option.value);
  });

  const sum = (qs: Question[]) => qs.reduce((t, q) => t + (values.get(q.id) || 0), 0) * d.multiplier;
  const scored = d.questions.filter((q) => q.scored);
  const total = sum(scored);
  const band = d.bands.find((b) => total >= b.min && total <= b.max);
  if (!band) throw new Error(`Screening tool ${d.code} has no band for score ${total}`);

  return {
    answers,
    result: {
      total,
      ...scoreRange(d, scored),
      band: { label: band.label, clinician: band.clinician, patient: band.patient },
      subscales: d.subscales.map((s) => {
        const qs = d.questions.filter((q) => s.questions.includes(q.id));
        const value = sum(qs);
        return {
          id: s.id, name: s.name, score: value, ...scoreRange(d, qs),
          label: s.bands?.find((b) => value >= b.min && value <= b.max)?.label ?? null,
        };
      }),
      alerts: d.alerts
        .filter((a) => {
          const v = a.question ? values.get(a.question) : total;
          return v !== undefined && v >= a.atLeast;
        })
        .map((a) => ({ severity: a.severity, message: a.message })),
    },
  };
}

/** What a patient may see of a tool: the questions and option labels only. No scores, bands or safety rules. */
export function questionsForPatient(d: ScreeningDefinition) {
  return {
    name: d.name,
    instructions: d.instructions,
    questions: d.questions.map((q) => ({
      id: q.id, text: q.text, type: q.type, required: q.required,
      options: q.type === 'choice' ? optionsOf(d, q).map((o) => o.label) : [],
    })),
  };
}

/** The answers in words, for the doctor's review screen. */
export function describeAnswers(d: ScreeningDefinition, answers: Answers) {
  return d.questions.map((q) => {
    const a = answers[q.id];
    const option = typeof a === 'number' && q.type === 'choice' ? optionsOf(d, q)[a] : undefined;
    return {
      id: q.id, text: q.text,
      answer: option ? option.label : typeof a === 'string' ? a : null,
      value: option && q.scored ? option.value : null,
    };
  });
}

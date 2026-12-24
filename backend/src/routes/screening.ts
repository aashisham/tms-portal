import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { assertDoctorAssigned, requireAuth, requireRoles, uuidParam } from '../middleware/auth';
import { writeAuditLog } from '../services/audit';
import { AUTHOR_NAME_SQL, primaryDoctorFor } from '../services/patientData';
import { SCREENING_TEMPLATES } from '../services/screeningTemplates';
import {
  answersSchema, definitionRange, describeAnswers, questionsForPatient, scoreScreening,
  ScreeningDefinition, screeningDefinitionSchema,
} from '../services/screening';

// Audit entries never contain answers, scores or interpretations: admins read the audit trail
// but may not see clinical results.
function audit(req: any, action: string, resourceType: string, resourceId: string, detail: string) {
  return writeAuditLog({
    actorUserId: req.user!.id, actorName: req.user!.name, actorRole: req.user!.role,
    action, resourceType, resourceId, detail, ip: req.ip,
  });
}

// ---------------------------------------------------------------------------
// Admin: manage the tools. No patient results are reachable from here.
// ---------------------------------------------------------------------------
export const adminScreeningRouter = Router();
adminScreeningRouter.use(requireAuth, requireRoles('SUPER_ADMIN'));

const LATEST_VERSION_SQL = `
  JOIN LATERAL (SELECT * FROM screening_tool_versions x WHERE x.tool_id = t.id ORDER BY x.version_no DESC LIMIT 1) v ON TRUE`;

adminScreeningRouter.get('/', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT t.id, t.code, t.is_available, v.version_no, v.definition, v.created_at AS updated_at,
              ${AUTHOR_NAME_SQL('v.created_by')} AS updated_by,
              (SELECT COUNT(*)::int FROM screening_assignments a WHERE a.tool_id = t.id) AS times_sent
         FROM screening_tools t ${LATEST_VERSION_SQL}
        ORDER BY t.code`
    );
    res.json({ tools: rows, templates: SCREENING_TEMPLATES });
  } catch (err) {
    next(err);
  }
});

/** Checks a definition without saving it and, when answers are given, scores them. */
adminScreeningRouter.post('/check', async (req, res, next) => {
  try {
    const { definition, answers } = z.object({ definition: screeningDefinitionSchema, answers: answersSchema.optional() }).parse(req.body);
    res.json({
      range: definitionRange(definition),
      preview: questionsForPatient(definition),
      result: answers ? scoreScreening(definition, answers).result : null,
    });
  } catch (err) {
    next(err);
  }
});

adminScreeningRouter.post('/', async (req, res, next) => {
  try {
    const { definition } = z.object({ definition: screeningDefinitionSchema }).parse(req.body);
    const client = await pool.connect();
    let id: string;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO screening_tools (code, created_by) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING id`,
        [definition.code, req.user!.id]
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `A tool with the code ${definition.code} already exists. Edit that one or choose another code` });
      }
      id = rows[0].id;
      await client.query(
        `INSERT INTO screening_tool_versions (tool_id, version_no, definition, created_by) VALUES ($1, 1, $2, $3)`,
        [id, JSON.stringify(definition), req.user!.id]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'SCREENING_TOOL_CREATED', 'SCREENING_TOOL', definition.code, `Added "${definition.name}" (not yet available to doctors).`);
    res.status(201).json({ id });
  } catch (err) {
    next(err);
  }
});

/** Saves an edit as a new version. Questionnaires already sent keep the version they were sent with. */
adminScreeningRouter.put('/:id', async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const { definition } = z.object({ definition: screeningDefinitionSchema }).parse(req.body);
    const client = await pool.connect();
    let version = 0;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT code FROM screening_tools WHERE id = $1 FOR UPDATE', [id]);
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Screening tool not found' });
      }
      if (rows[0].code !== definition.code) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `The code of a saved tool cannot change (keep ${rows[0].code}). Add a new tool instead` });
      }
      const { rows: v } = await client.query(
        `INSERT INTO screening_tool_versions (tool_id, version_no, definition, created_by)
         SELECT $1, MAX(version_no) + 1, $2, $3 FROM screening_tool_versions WHERE tool_id = $1 RETURNING version_no`,
        [id, JSON.stringify(definition), req.user!.id]
      );
      version = v[0].version_no;
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'SCREENING_TOOL_UPDATED', 'SCREENING_TOOL', definition.code, `Saved version ${version}.`);
    res.json({ id, version });
  } catch (err) {
    next(err);
  }
});

adminScreeningRouter.post('/:id/availability', async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const { available } = z.object({ available: z.boolean() }).parse(req.body);
    const { rows } = await pool.query('UPDATE screening_tools SET is_available = $2 WHERE id = $1 RETURNING code', [id, available]);
    if (!rows[0]) return res.status(404).json({ error: 'Screening tool not found' });
    await audit(req, available ? 'SCREENING_TOOL_ENABLED' : 'SCREENING_TOOL_DISABLED', 'SCREENING_TOOL', rows[0].code,
      available ? 'Doctors can now send this tool to patients.' : 'Doctors can no longer send this tool. Ones already sent stay open.');
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Doctor: decide who gets a tool, review the result, decide what the patient sees.
// ---------------------------------------------------------------------------
export const screeningRouter = Router();
screeningRouter.use(requireAuth, requireRoles('DOCTOR'));

/** Tools the doctor can send, and everything already sent to the doctor's assigned patients. */
screeningRouter.get('/', async (req, res, next) => {
  try {
    const [tools, assignments] = await Promise.all([
      pool.query(
        `SELECT t.id, t.code, v.version_no, v.definition FROM screening_tools t ${LATEST_VERSION_SQL}
          WHERE t.is_available ORDER BY t.code`
      ),
      pool.query(
        `SELECT a.*, a.due_date::text AS due_date, t.code, v.version_no, v.definition,
                p.full_name AS patient_name, p.patient_public_id,
                ${AUTHOR_NAME_SQL('a.assigned_by')} AS assigned_by_name, ${AUTHOR_NAME_SQL('a.reviewed_by')} AS reviewed_by_name
           FROM screening_assignments a
           JOIN screening_tools t ON t.id = a.tool_id
           JOIN screening_tool_versions v ON v.id = a.tool_version_id
           JOIN patient_accounts p ON p.id = a.patient_id
           JOIN patient_doctor_assignments pda ON pda.patient_id = a.patient_id AND pda.unassigned_at IS NULL AND pda.doctor_id = $1
          ORDER BY COALESCE(a.submitted_at, a.assigned_at) DESC
          LIMIT 1000`,
        [req.user!.doctorId]
      ),
    ]);
    res.json({
      tools: tools.rows.map((t: any) => ({
        id: t.id, code: t.code, version: t.version_no, name: t.definition.name, description: t.definition.description,
        questionCount: t.definition.questions.length,
      })),
      assignments: assignments.rows.map(({ definition, answers_json, result_json, ...a }: any) => ({
        ...a,
        name: definition.name,
        result: result_json,
        answers: answers_json ? describeAnswers(definition, answers_json) : [],
      })),
    });
  } catch (err) {
    next(err);
  }
});

screeningRouter.post('/patients/:patientId/assign', async (req, res, next) => {
  try {
    const patientId = uuidParam(req.params.patientId);
    if (!(await assertDoctorAssigned(req.user!.doctorId!, patientId))) return res.status(403).json({ error: 'Not assigned to this patient' });
    const body = z.object({
      toolId: z.guid(),
      dueDate: z.iso.date().optional(),
      note: z.string().trim().max(500).optional(),
    }).parse(req.body);
    const { rows: tools } = await pool.query(
      `SELECT t.id, t.code, v.id AS version_id FROM screening_tools t ${LATEST_VERSION_SQL} WHERE t.id = $1 AND t.is_available`,
      [body.toolId]
    );
    if (!tools[0]) return res.status(404).json({ error: 'This screening tool is not available' });
    const { rows } = await pool.query(
      `INSERT INTO screening_assignments (patient_id, tool_id, tool_version_id, assigned_by, due_date, note_to_patient)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (patient_id, tool_id) WHERE status = 'ASSIGNED' DO NOTHING RETURNING id`,
      [patientId, tools[0].id, tools[0].version_id, req.user!.id, body.dueDate || null, body.note || null]
    );
    if (!rows[0]) return res.status(409).json({ error: 'The patient already has this questionnaire waiting' });
    await audit(req, 'SCREENING_ASSIGNED', 'SCREENING', rows[0].id, `${tools[0].code} sent to the patient's portal.`);
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    next(err);
  }
});

/** Only a doctor currently assigned to the patient can act on a questionnaire. Others get 404. */
const OWNED_SQL = `EXISTS (SELECT 1 FROM patient_doctor_assignments pda
  WHERE pda.patient_id = a.patient_id AND pda.doctor_id = $2 AND pda.unassigned_at IS NULL)`;

screeningRouter.post('/assignments/:id/withdraw', async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const { rowCount } = await pool.query(
      `UPDATE screening_assignments a SET status = 'WITHDRAWN' WHERE a.id = $1 AND a.status = 'ASSIGNED' AND ${OWNED_SQL}`,
      [id, req.user!.doctorId]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found, or the patient has already answered it' });
    await audit(req, 'SCREENING_WITHDRAWN', 'SCREENING', id, 'Removed from the patient portal before it was answered.');
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/**
 * Records the doctor's review and decides what the patient sees. Can be repeated, for example to
 * share a result that was first kept private, or to stop sharing it.
 */
screeningRouter.post('/assignments/:id/review', async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const body = z.object({
      share: z.boolean(),
      shareScore: z.boolean().default(false),
      patientMessage: z.string().trim().max(2000).default(''),
      clinicianNote: z.string().trim().max(5000).default(''),
    }).refine((b) => !b.share || b.patientMessage.length >= 3, { path: ['patientMessage'], message: 'Write the message the patient will see' })
      .parse(req.body);
    const { rowCount } = await pool.query(
      `UPDATE screening_assignments a
          SET status = 'REVIEWED', reviewed_by = $3, reviewed_at = NOW(), clinician_note = $4,
              released_at = CASE WHEN $5::boolean THEN COALESCE(a.released_at, NOW()) END,
              share_score = $6, patient_message = $7
        WHERE a.id = $1 AND a.status IN ('SUBMITTED', 'REVIEWED') AND ${OWNED_SQL}`,
      [id, req.user!.doctorId, req.user!.id, body.clinicianNote || null, body.share, body.share && body.shareScore, body.patientMessage || null]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found, or the patient has not answered it yet' });
    await audit(req, body.share ? 'SCREENING_RESULT_SHARED' : 'SCREENING_RESULT_KEPT_PRIVATE', 'SCREENING', id,
      body.share ? `Reviewed and shared with the patient (${body.shareScore ? 'with' : 'without'} score).` : 'Reviewed. Not visible to the patient.');
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Patient: answer what the doctor sent; see only what the doctor shared.
// ---------------------------------------------------------------------------
export const portalScreeningRouter = Router();
portalScreeningRouter.use(requireAuth, requireRoles('PATIENT'));

portalScreeningRouter.get('/', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.status, a.due_date::text AS due_date, a.note_to_patient, a.submitted_at, a.released_at, a.share_score,
              a.patient_message, a.result_json, v.definition
         FROM screening_assignments a JOIN screening_tool_versions v ON v.id = a.tool_version_id
        WHERE a.patient_id = $1 AND a.status <> 'WITHDRAWN'
        ORDER BY a.assigned_at DESC`,
      [req.user!.patientId]
    );
    res.json({
      toAnswer: rows.filter((r: any) => r.status === 'ASSIGNED').map((r: any) => ({
        id: r.id, dueDate: r.due_date, note: r.note_to_patient, ...questionsForPatient(r.definition),
      })),
      // Built field by field so an unreleased result can never slip into the response.
      answered: rows.filter((r: any) => r.status !== 'ASSIGNED').map((r: any) => ({
        id: r.id, name: r.definition.name, submittedAt: r.submitted_at,
        shared: r.released_at
          ? {
              message: r.patient_message,
              score: r.share_score ? { total: r.result_json.total, max: r.result_json.max, label: r.result_json.band.label } : null,
            }
          : null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

portalScreeningRouter.post('/:id/submit', async (req, res, next) => {
  try {
    const id = uuidParam(req.params.id);
    const { answers: raw } = z.object({ answers: answersSchema }).parse(req.body);
    const doctor = await primaryDoctorFor(req.user!.patientId!);
    const client = await pool.connect();
    let urgent = false;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT a.status, v.definition FROM screening_assignments a JOIN screening_tool_versions v ON v.id = a.tool_version_id
          WHERE a.id = $1 AND a.patient_id = $2 AND a.status <> 'WITHDRAWN' FOR UPDATE OF a`,
        [id, req.user!.patientId]
      );
      if (!rows[0] || rows[0].status !== 'ASSIGNED') {
        await client.query('ROLLBACK');
        return res.status(rows[0] ? 409 : 404).json({ error: rows[0] ? 'You have already sent these answers' : 'Questionnaire not found' });
      }
      const definition = rows[0].definition as ScreeningDefinition;
      const { answers, result } = scoreScreening(definition, raw);
      await client.query(
        `UPDATE screening_assignments SET status = 'SUBMITTED', answers_json = $2, result_json = $3, submitted_at = NOW() WHERE id = $1`,
        [id, JSON.stringify(answers), JSON.stringify(result)]
      );
      // Written in the same transaction: answers can never be stored without their safety alert.
      for (const a of result.alerts) {
        await client.query(
          `INSERT INTO safety_alerts (patient_id, assigned_doctor_id, severity, trigger_summary) VALUES ($1,$2,$3,$4)`,
          [req.user!.patientId, doctor?.id || null, a.severity, a.message]
        );
      }
      urgent = result.alerts.some((a) => a.severity === 'CRITICAL');
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req, 'SCREENING_SUBMITTED', 'SCREENING', id, 'Patient sent their answers for review.');
    // Only the urgent flag is returned, so the patient can be shown crisis guidance. Never the score.
    res.status(201).json({ ok: true, urgent });
  } catch (err) {
    next(err);
  }
});

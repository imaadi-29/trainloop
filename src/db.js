// Database layer: plain Postgres via `pg`. No ORM, no AI — just storage.
import pg from 'pg';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

const connectionString = process.env.DATABASE_URL || 'postgres://postgres@localhost/trainloop?host=/tmp';
const needsSsl = /sslmode=require|neon\.tech|render\.com|supabase/.test(connectionString);

export const pool = new pg.Pool({
  connectionString,
  ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
  max: 5,
});

export const q = (text, params) => pool.query(text, params);

export async function initSchema() {
  await q(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id            SERIAL PRIMARY KEY,
      name          TEXT NOT NULL,
      email         TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      mcp_key       TEXT NOT NULL UNIQUE,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token        TEXT PRIMARY KEY,
      workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      expires_at   TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS modules (
      id           SERIAL PRIMARY KEY,
      workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      title        TEXT NOT NULL,
      summary      TEXT NOT NULL DEFAULT '',
      sections     JSONB NOT NULL DEFAULT '[]',
      questions    JSONB NOT NULL DEFAULT '[]',
      pass_mark    INT NOT NULL DEFAULT 80,
      status       TEXT NOT NULL DEFAULT 'draft',
      share_code   TEXT NOT NULL UNIQUE,
      created_via  TEXT NOT NULL DEFAULT 'claude',
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS attempts (
      id          SERIAL PRIMARY KEY,
      module_id   INT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
      staff_name  TEXT NOT NULL,
      answers     JSONB NOT NULL,
      score       INT NOT NULL,
      total       INT NOT NULL,
      percent     INT NOT NULL,
      passed      BOOLEAN NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS attempts_module_idx ON attempts(module_id);
    CREATE INDEX IF NOT EXISTS modules_ws_idx ON modules(workspace_id);
  `);
}

export const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('hex');
export const shareCode = () => crypto.randomBytes(5).toString('base64url');

export async function createWorkspace({ name, email, password }) {
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await q(
    `INSERT INTO workspaces (name, email, password_hash, mcp_key) VALUES ($1, lower($2), $3, $4) RETURNING *`,
    [name, email, hash, randomToken(20)]
  );
  return rows[0];
}

// Ensures the evaluator test account exists (idempotent).
export async function ensureDemoAccount() {
  const email = process.env.DEMO_EMAIL || 'demo@trainloop.app';
  const password = process.env.DEMO_PASSWORD || 'demo1234';
  const { rows } = await q(`SELECT id FROM workspaces WHERE email = lower($1)`, [email]);
  if (!rows.length) {
    await createWorkspace({ name: 'Demo Café Group', email, password });
    console.log(`Demo account created: ${email}`);
  }
}

// --- Module helpers shared by the web API and the MCP tools ---

export async function insertModule(workspaceId, m, createdVia = 'claude') {
  const { rows } = await q(
    `INSERT INTO modules (workspace_id, title, summary, sections, questions, pass_mark, share_code, created_via)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [workspaceId, m.title, m.summary || '', JSON.stringify(m.sections || []), JSON.stringify(m.questions || []),
     m.pass_mark ?? 80, shareCode(), createdVia]
  );
  return rows[0];
}

export async function getModule(workspaceId, id) {
  const { rows } = await q(`SELECT * FROM modules WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
  return rows[0] || null;
}

export async function updateModule(workspaceId, id, patch) {
  const current = await getModule(workspaceId, id);
  if (!current) return null;
  const next = {
    title: patch.title ?? current.title,
    summary: patch.summary ?? current.summary,
    sections: patch.sections ?? current.sections,
    questions: patch.questions ?? current.questions,
    pass_mark: patch.pass_mark ?? current.pass_mark,
    status: patch.status ?? current.status,
  };
  const { rows } = await q(
    `UPDATE modules SET title=$1, summary=$2, sections=$3, questions=$4, pass_mark=$5, status=$6, updated_at=now()
     WHERE id=$7 AND workspace_id=$8 RETURNING *`,
    [next.title, next.summary, JSON.stringify(next.sections), JSON.stringify(next.questions), next.pass_mark,
     next.status, id, workspaceId]
  );
  return rows[0];
}

export async function listModules(workspaceId) {
  const { rows } = await q(
    `SELECT m.id, m.title, m.summary, m.status, m.share_code, m.pass_mark, m.created_via, m.created_at, m.updated_at,
            jsonb_array_length(m.questions) AS question_count,
            COUNT(a.id)::int AS attempts,
            COUNT(a.id) FILTER (WHERE a.passed)::int AS passes
       FROM modules m LEFT JOIN attempts a ON a.module_id = m.id
      WHERE m.workspace_id = $1
      GROUP BY m.id ORDER BY m.updated_at DESC`,
    [workspaceId]
  );
  return rows;
}

export async function moduleResults(workspaceId, moduleId) {
  const m = await getModule(workspaceId, moduleId);
  if (!m) return null;
  const { rows } = await q(
    `SELECT id, staff_name, score, total, percent, passed, created_at FROM attempts
      WHERE module_id = $1 ORDER BY created_at DESC`,
    [moduleId]
  );
  // Latest attempt per person = their current status.
  const latest = new Map();
  for (const r of rows) if (!latest.has(r.staff_name.toLowerCase())) latest.set(r.staff_name.toLowerCase(), r);
  const people = [...latest.values()];
  return {
    module: { id: m.id, title: m.title, pass_mark: m.pass_mark, status: m.status },
    total_attempts: rows.length,
    people_count: people.length,
    passed: people.filter(p => p.passed).map(p => ({ name: p.staff_name, percent: p.percent, at: p.created_at })),
    not_passed: people.filter(p => !p.passed).map(p => ({ name: p.staff_name, percent: p.percent, at: p.created_at })),
    attempts: rows,
  };
}

// Deterministic grading: compare chosen option index with the stored correct index.
export function grade(questions, answers, passMark) {
  let score = 0;
  const review = questions.map((qq, i) => {
    const chosen = Number.isInteger(answers?.[i]) ? answers[i] : null;
    const correct = chosen === qq.correct_index;
    if (correct) score++;
    return { question: qq.question, chosen, correct_index: qq.correct_index, correct, explanation: qq.explanation || '' };
  });
  const total = questions.length;
  const percent = total ? Math.round((score / total) * 100) : 0;
  return { score, total, percent, passed: percent >= passMark, review };
}

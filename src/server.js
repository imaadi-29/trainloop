// TrainLoop web server: one process serves the MCP endpoint, the JSON API and the web pages.
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as db from './db.js';
import { buildMcpServer } from './mcp.js';
import { moduleBody, modulePatch, checkQuestions } from './validation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

const baseUrl = (req) => process.env.PUBLIC_URL?.replace(/\/$/, '') || `${req.protocol}://${req.get('host')}`;
const SESSION_DAYS = 14;

// ---------------------------------------------------------------- MCP endpoint
// Each workspace has a secret connector URL: /mcp/<mcp_key>. The key identifies the workspace,
// so Claude only ever sees and changes that customer's data. Stateless: a fresh server per request.
app.post('/mcp/:key', async (req, res) => {
  const { rows } = await db.q('SELECT * FROM workspaces WHERE mcp_key = $1', [req.params.key]);
  if (!rows.length) return res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unknown connector key' }, id: null });
  try {
    const server = buildMcpServer(rows[0], baseUrl(req));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('MCP error', e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});
// Stateless server: no server-initiated streams or sessions to delete.
app.all('/mcp/:key', (req, res) =>
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));
// Authless connector: tell clients plainly there is no OAuth to discover.
app.all('/.well-known/{*rest}', (req, res) => res.status(404).json({ error: 'not_found' }));

// ---------------------------------------------------------------- Auth
async function auth(req, res, next) {
  const token = req.cookies.tl_session;
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  const { rows } = await db.q(
    `SELECT w.* FROM sessions s JOIN workspaces w ON w.id = s.workspace_id WHERE s.token = $1 AND s.expires_at > now()`, [token]);
  if (!rows.length) return res.status(401).json({ error: 'Session expired' });
  req.ws = rows[0];
  next();
}

async function startSession(res, workspaceId) {
  const token = db.randomToken();
  await db.q(`INSERT INTO sessions (token, workspace_id, expires_at) VALUES ($1, $2, now() + interval '${SESSION_DAYS} days')`, [token, workspaceId]);
  res.cookie('tl_session', token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: SESSION_DAYS * 864e5 });
}

app.post('/api/signup', async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password || password.length < 8) return res.status(400).json({ error: 'Name, email and a password of 8+ characters are required' });
  try {
    const ws = await db.createWorkspace({ name, email, password });
    await startSession(res, ws.id);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'An account with this email already exists' });
    throw e;
  }
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body || {};
  const { rows } = await db.q('SELECT * FROM workspaces WHERE email = lower($1)', [email || '']);
  if (!rows.length || !(await bcrypt.compare(password || '', rows[0].password_hash))) return res.status(401).json({ error: 'Wrong email or password' });
  await startSession(res, rows[0].id);
  res.json({ ok: true });
});

app.post('/api/logout', async (req, res) => {
  if (req.cookies.tl_session) await db.q('DELETE FROM sessions WHERE token = $1', [req.cookies.tl_session]);
  res.clearCookie('tl_session');
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  res.json({ name: req.ws.name, email: req.ws.email, connector_url: `${baseUrl(req)}/mcp/${req.ws.mcp_key}` });
});

// ---------------------------------------------------------------- Manager API (logged in)
app.get('/api/modules', auth, async (req, res) => res.json(await db.listModules(req.ws.id)));

app.post('/api/modules', auth, async (req, res) => {
  const parsed = moduleBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
  try { checkQuestions(parsed.data.questions); } catch (e) { return res.status(400).json({ error: e.message }); }
  res.json(await db.insertModule(req.ws.id, parsed.data, 'app'));
});

app.get('/api/modules/:id', auth, async (req, res) => {
  const m = await db.getModule(req.ws.id, Number(req.params.id));
  if (!m) return res.status(404).json({ error: 'Not found' });
  res.json({ ...m, staff_url: `${baseUrl(req)}/t/${m.share_code}` });
});

app.put('/api/modules/:id', auth, async (req, res) => {
  const parsed = modulePatch.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
  try { if (parsed.data.questions) checkQuestions(parsed.data.questions); } catch (e) { return res.status(400).json({ error: e.message }); }
  const m = await db.updateModule(req.ws.id, Number(req.params.id), parsed.data);
  if (!m) return res.status(404).json({ error: 'Not found' });
  res.json(m);
});

app.delete('/api/modules/:id', auth, async (req, res) => {
  const r = await db.q('DELETE FROM modules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.ws.id]);
  res.json({ deleted: r.rowCount });
});

app.get('/api/modules/:id/results', auth, async (req, res) => {
  const r = await db.moduleResults(req.ws.id, Number(req.params.id));
  if (!r) return res.status(404).json({ error: 'Not found' });
  res.json(r);
});

// ---------------------------------------------------------------- Staff API (public, by share code)
async function publishedByCode(code) {
  const { rows } = await db.q(
    `SELECT m.*, w.name AS workspace_name FROM modules m JOIN workspaces w ON w.id = m.workspace_id WHERE m.share_code = $1`, [code]);
  return rows[0] || null;
}

app.get('/api/t/:code', async (req, res) => {
  const m = await publishedByCode(req.params.code);
  if (!m) return res.status(404).json({ error: 'Training not found' });
  if (m.status !== 'published') return res.status(403).json({ error: 'This training has not been published yet' });
  // Never send correct answers to the browser — grading happens on the server.
  res.json({
    title: m.title, summary: m.summary, workspace: m.workspace_name, pass_mark: m.pass_mark, sections: m.sections,
    questions: m.questions.map(({ question, options }) => ({ question, options })),
  });
});

app.post('/api/t/:code/attempts', async (req, res) => {
  const m = await publishedByCode(req.params.code);
  if (!m || m.status !== 'published') return res.status(404).json({ error: 'Training not available' });
  const name = String(req.body?.staff_name || '').trim().slice(0, 100);
  const answers = Array.isArray(req.body?.answers) ? req.body.answers.slice(0, m.questions.length) : [];
  if (!name) return res.status(400).json({ error: 'Please enter your name' });
  const result = db.grade(m.questions, answers, m.pass_mark);
  await db.q(
    `INSERT INTO attempts (module_id, staff_name, answers, score, total, percent, passed) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [m.id, name, JSON.stringify(answers), result.score, result.total, result.percent, result.passed]);
  res.json({ ...result, pass_mark: m.pass_mark });
});

// ---------------------------------------------------------------- Pages
app.get('/t/:code', (req, res) => res.sendFile(path.join(__dirname, '../public/take.html')));
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(express.static(path.join(__dirname, '../public'), { extensions: ['html'] }));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

const port = Number(process.env.PORT) || 3000;
await db.initSchema();
await db.ensureDemoAccount();
app.listen(port, () => console.log(`TrainLoop listening on :${port}`));

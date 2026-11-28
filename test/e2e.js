// End-to-end test: real MCP client -> server -> Postgres -> web API -> staff attempt -> results back via MCP.
// Usage: BASE=http://localhost:3000 node test/e2e.js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';

const BASE = process.env.BASE || 'http://localhost:3000';
const EMAIL = process.env.DEMO_EMAIL || 'demo@trainloop.app';
const PASSWORD = process.env.DEMO_PASSWORD || 'demo1234';
let cookie = '';

async function api(method, path, body) {
  const r = await fetch(BASE + path, {
    method, headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = r.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  return { status: r.status, body: await r.json() };
}
const step = (s) => console.log('✓', s);

// 1. Log in as the manager and get the workspace's connector URL
assert.equal((await api('POST', '/api/login', { email: EMAIL, password: 'wrong-password' })).status, 401);
assert.equal((await api('POST', '/api/login', { email: EMAIL, password: PASSWORD })).status, 200);
const me = (await api('GET', '/api/me')).body;
step(`login works; connector URL = ${me.connector_url}`);

// 2. Connect as an MCP client (what Claude does) and list tools
const client = new Client({ name: 'e2e-test', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(me.connector_url)));
const tools = (await client.listTools()).tools.map((t) => t.name).sort();
assert.deepEqual(tools, ['create_training_module', 'get_training_module', 'get_training_results', 'list_training_modules', 'update_training_module']);
step(`MCP connected; tools: ${tools.join(', ')}`);

// 3. Bad input from Claude is rejected (correct_index out of range)
const bad = await client.callTool({ name: 'create_training_module', arguments: {
  title: 'Bad', sections: [{ heading: 'x', body: 'y' }], questions: [{ question: 'q', options: ['a', 'b'], correct_index: 5 }] } });
assert.equal(bad.isError, true);
step('invalid module rejected: ' + bad.content[0].text);

// 4. Claude creates a module
const created = await client.callTool({ name: 'create_training_module', arguments: {
  title: 'Food Safety: Opening Checklist',
  summary: 'What every team member must check before the café opens.',
  sections: [
    { heading: 'Temperatures', body: '- Fridges must read 1-5°C\n- Freezers -18°C or colder\n- Log both on the sheet' },
    { heading: 'Hygiene', body: '- Wash hands for 20 seconds\n- Sanitise prep surfaces before use' },
  ],
  questions: [
    { question: 'What is the safe fridge range?', options: ['1-5°C', '6-10°C', '0-12°C'], correct_index: 0, explanation: 'Bacteria grow quickly above 5°C.' },
    { question: 'How long should you wash your hands?', options: ['5 seconds', '20 seconds', '1 minute'], correct_index: 1 },
  ],
  pass_mark: 100,
} });
assert.notEqual(created.isError, true, created.content?.[0]?.text);
const info = JSON.parse(created.content[0].text);
step(`Claude created module #${info.module_id} (${info.status})`);

// 5. It shows up in the app (web API), as a draft
const mod = (await api('GET', `/api/modules/${info.module_id}`)).body;
assert.equal(mod.title, 'Food Safety: Opening Checklist');
assert.equal(mod.status, 'draft');
const code = mod.staff_url.split('/t/')[1];
assert.equal((await api('GET', `/api/t/${code}`)).status, 403);
step('module visible in app; staff link blocked while draft');

// 6. Manager edits a question and publishes in the app
const questions = structuredClone(mod.questions);
questions[1].question = 'How long must you wash your hands for?';
questions.push({ question: 'Where do you log temperatures?', options: ['On the sheet', 'Nowhere'], correct_index: 0 });
const put = await api('PUT', `/api/modules/${info.module_id}`, { questions, status: 'published' });
assert.equal(put.status, 200, JSON.stringify(put.body));
step('manager edited question + added one + published');

// 7. Edits persist (fresh read) and Claude sees them via MCP
const again = (await api('GET', `/api/modules/${info.module_id}`)).body;
assert.equal(again.questions.length, 3);
assert.equal(again.questions[1].question, 'How long must you wash your hands for?');
const viaMcp = JSON.parse((await client.callTool({ name: 'get_training_module', arguments: { module_id: info.module_id } })).content[0].text);
assert.equal(viaMcp.questions[1].question, 'How long must you wash your hands for?');
step('edits persisted and visible to Claude via get_training_module');

// 8. Staff take it: answers hidden from browser, graded on server
const pub = (await api('GET', `/api/t/${code}`)).body;
assert.equal(pub.questions[0].correct_index, undefined);
const fail = (await api('POST', `/api/t/${code}/attempts`, { staff_name: 'Ravi', answers: [0, 0, 0] })).body;
assert.equal(fail.passed, false); assert.equal(fail.score, 2);
const pass = (await api('POST', `/api/t/${code}/attempts`, { staff_name: 'Priya', answers: [0, 1, 0] })).body;
assert.equal(pass.passed, true); assert.equal(pass.percent, 100);
step('staff attempts graded: Ravi 67% fail, Priya 100% pass (answers never sent to browser)');

// 9. Claude asks who hasn't passed
const res = JSON.parse((await client.callTool({ name: 'get_training_results', arguments: { module_id: info.module_id } })).content[0].text);
assert.deepEqual(res.passed.map((p) => p.name), ['Priya']);
assert.deepEqual(res.not_passed.map((p) => p.name), ['Ravi']);
step('Claude reads results via MCP: passed=[Priya], not_passed=[Ravi]');

// 10. Claude updates the module; workspace isolation; bad connector key
const upd = await client.callTool({ name: 'update_training_module', arguments: { module_id: info.module_id, pass_mark: 70 } });
assert.notEqual(upd.isError, true);
assert.equal((await api('GET', `/api/modules/${info.module_id}`)).body.pass_mark, 70);
const badKey = await fetch(BASE + '/mcp/not-a-real-key', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
assert.equal(badKey.status, 404);
const savedCookie = cookie; cookie = '';
assert.equal((await api('GET', `/api/modules/${info.module_id}`)).status, 401);
cookie = savedCookie;
step('Claude update persisted; unknown connector key 404; API requires login');

await client.close();
console.log('\nALL E2E CHECKS PASSED');

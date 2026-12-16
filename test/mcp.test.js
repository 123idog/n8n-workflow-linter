'use strict';

/** Drives the real server process through the official client, the way an AI tool does. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/client');
const { StdioClientTransport } = require('@modelcontextprotocol/client/stdio');

const BIN = path.join(__dirname, '..', 'bin', 'n8n-lint-mcp.js');
const BAD = path.join(__dirname, '..', 'examples', 'bad-workflow.json');
const KEY = 'test-key';

async function connect(t, env = {}) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [BIN], env: { PATH: process.env.PATH, ...env } })
  );
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join('\n'), isError: Boolean(r.isError) };
  };
  return { client, call };
}

/** A stand-in n8n API: 3 active workflows over 2 pages. */
async function fakeN8n(t) {
  const bad = { ...JSON.parse(fs.readFileSync(BAD, 'utf8')), id: 'bad1', name: 'Broken one' };
  const ok = (id) => ({ id, name: `Fine ${id}`, nodes: [], connections: {}, settings: {} });
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    const send = (code, body, headers = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-n8n-api-key'] !== KEY) return send(401, {});
    if (req.url.startsWith('/api/v1/workflows?')) {
      return req.url.includes('cursor=p2')
        ? send(200, { data: [bad], nextCursor: null })
        : send(200, { data: [ok('a'), ok('b')], nextCursor: 'p2' });
    }
    if (req.url === '/api/v1/workflows/bad1') return send(200, bad);
    if (req.url === '/api/v1/workflows/moved') return send(302, {}, { location: 'http://127.0.0.1:1/steal' });
    return send(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test('offline: only the file tools are offered', async (t) => {
  const { client } = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ['lint_workflow', 'list_rules']);
  assert.ok(tools.every((x) => x.annotations.readOnlyHint));
  assert.equal(tools.find((x) => x.name === 'lint_workflow').inputSchema.properties.id, undefined);
});

test('lints a file, with and without explanations', async (t) => {
  const { call } = await connect(t);
  const plain = await call('lint_workflow', { path: BAD });
  assert.match(plain.text, /N004 \[Get Pending Rows\]/);
  assert.doesNotMatch(plain.text, /why:/);
  assert.match((await call('lint_workflow', { path: BAD, explain: true })).text, /why:/);
  assert.doesNotMatch((await call('lint_workflow', { path: BAD, ignore: ['N004'] })).text, /N004/);
});

test('bad input is an error the model can act on, and never quotes the file', async (t) => {
  const { call } = await connect(t);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-')), 'private.txt');
  fs.writeFileSync(file, 'hunter2 is my password');
  const notJson = await call('lint_workflow', { path: file });
  assert.ok(notJson.isError);
  assert.match(notJson.text, /not valid JSON/);
  assert.doesNotMatch(notJson.text, /hunter2/);
  assert.match((await call('lint_workflow', { path: 'nope.json' })).text, /ENOENT/);
  assert.ok((await call('lint_workflow')).isError);
});

test('lints a live workflow by id, with GET requests only', async (t) => {
  const n8n = await fakeN8n(t);
  const { call } = await connect(t, { N8N_API_URL: `${n8n.url}/api/v1/`, N8N_API_KEY: KEY });
  assert.match((await call('lint_workflow', { id: 'bad1' })).text, /^Broken one: \d+ error/);
  assert.match((await call('lint_workflow', { id: 'zzz' })).text, /no workflow with that id/);
  assert.ok((await call('lint_workflow', { id: 'bad1', path: BAD })).isError);
  await call('lint_workflow', { id: '../credentials' });
  assert.ok(n8n.seen.every((r) => r.method === 'GET' && r.url.startsWith('/api/v1/workflows')));
});

test('scans every page of active workflows and says when the list is cut', async (t) => {
  const n8n = await fakeN8n(t);
  const { call } = await connect(t, { N8N_API_URL: n8n.url, N8N_API_KEY: KEY });
  const all = await call('lint_active_workflows');
  assert.match(all.text, /Checked 3 active workflows; 1 have findings/);
  assert.match(all.text, /bad1 Broken one: \d+ error/);
  const cut = await call('lint_active_workflows', { rule: 'n002', limit: 1 });
  assert.match(cut.text, /\[Create Lead\]/);
  assert.match(cut.text, /showing 1 of 2/);
  assert.ok((await call('lint_active_workflows', { rule: 'N999' })).isError);
});

test('the API key is not leaked by errors or carried through a redirect', async (t) => {
  const n8n = await fakeN8n(t);
  const wrong = await connect(t, { N8N_API_URL: n8n.url, N8N_API_KEY: 'wrong-key-123' });
  const refused = await wrong.call('lint_active_workflows');
  assert.match(refused.text, /refused the API key/);
  assert.doesNotMatch(refused.text, /wrong-key-123/);
  const { call } = await connect(t, { N8N_API_URL: n8n.url, N8N_API_KEY: KEY });
  assert.match((await call('lint_workflow', { id: 'moved' })).text, /Cannot reach n8n/);
});

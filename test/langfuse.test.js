// The real server against a fake Langfuse. All data here is made up.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test, before, beforeEach, after } = require('node:test');
const { listen, startServer } = require('./server-helper');

const USER = 'tester';
const PUBLIC_KEY = 'pk-test';
const at = (minute, second = 0) => `2026-12-01T10:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`;

// ── Fake Langfuse ───────────────────────────────────────────────────────────
let traces = [];
let requests = [];
let secret = 'sk-test-one';
let answer = null; // overrides every answer: { status, body }

const fake = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://fake');
  requests.push(`${req.method} ${url.pathname}`);
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (answer) return send(answer.status, answer.body);
  const expected = `Basic ${Buffer.from(`${PUBLIC_KEY}:${secret}`).toString('base64')}`;
  if (req.headers.authorization !== expected) return send(401, { message: 'Invalid credentials' });
  const one = url.pathname.match(/^\/api\/public\/traces\/(.+)$/);
  if (one) return send(200, traces.find(t => t.id === one[1]));
  // Newest first, two per page, observations as ids: like the real list.
  const found = traces.filter(t => t.sessionId === url.searchParams.get('sessionId')).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const page = Number(url.searchParams.get('page'));
  return send(200, {
    data: found.slice((page - 1) * 2, page * 2).map(({ input, output, metadata, ...t }) => ({ ...t, observations: t.observations.map(o => o.id) })),
    meta: { page, limit: 2, totalItems: found.length, totalPages: Math.ceil(found.length / 2) },
  });
});

// ── Synthetic traces, as the sending hook writes them ─────────────
const tool = (generation, id, name, input, output, extra) => ({
  id: randomUUID(), type: 'TOOL', name: `Tool: ${name}`, parentObservationId: generation, startTime: at(1, 5), endTime: at(1, 6),
  input, output, metadata: { tool_name: name, tool_id: id }, usageDetails: {}, ...extra,
});
const generation = (index, { text, calls = [], usage, id = randomUUID(), ...extra } = {}) => ({
  id, type: 'GENERATION', name: `Generation ${index + 1}`, startTime: at(1, index), endTime: at(1, index + 1), model: 'model-test',
  input: { role: 'user', content: 'what the model saw' },
  output: { role: 'assistant', ...(text ? { content: text } : {}), ...(calls.length ? { tool_calls: calls.map(([callId, name, input]) => ({ id: callId, name, input })) } : {}) },
  metadata: { assistant_index: index, resourceAttributes: { sdk: 'noise' } }, usageDetails: usage || {}, ...extra,
});
function addTrace(sessionId, turn, prompt, observations, extra) {
  const trace = {
    id: randomUUID(), sessionId, userId: USER, name: `Claude Code - Turn ${turn}`, tags: ['claude-code'], timestamp: at(turn), updatedAt: at(turn, 30),
    input: { role: 'user', content: prompt }, output: { role: 'assistant', content: 'last reply' },
    metadata: { turn_number: turn, cli_version: '9.9.9', git_branch: 'branch-test' },
    observations: [...observations].reverse(), // the API promises no order
    ...extra,
  };
  traces.push(trace);
  return trace;
}

// ── Server ──────────────────────────────────────────────────────────────────
let server, baseUrl, configDir, keyFile, lookups;
const configFile = () => path.join(configDir, 'langfuse.json');
function writeConfig(changes) {
  const config = {
    baseUrl, projectId: 'project-test', publicKey: PUBLIC_KEY, userId: USER,
    // Prints the key file and counts how often it was asked.
    secretKeyCommand: [process.execPath, '-e', `const fs = require('fs'); fs.appendFileSync(${JSON.stringify(lookups)}, 'x'); process.stdout.write(fs.readFileSync(${JSON.stringify(keyFile)}, 'utf8') + '\\n')`],
    ...changes,
  };
  // A new text gives a new connection: every test starts without a key.
  fs.writeFileSync(configFile(), JSON.stringify({ ...config, test: randomUUID() }));
}
const lookupCount = () => (fs.existsSync(lookups) ? fs.readFileSync(lookups, 'utf8').length : 0);
const open = id => server.get(`/api/langfuse/transcript/${id}`);

before(async () => {
  baseUrl = `http://127.0.0.1:${await listen(fake, '127.0.0.1')}`;
  server = await startServer();
  configDir = path.join(server.home, '.config/claude-explorer');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(path.join(server.home, 'outside'));
  keyFile = path.join(server.home, 'outside/key');
  lookups = path.join(server.home, 'outside/lookups');
});
beforeEach(() => {
  traces = []; requests = []; secret = 'sk-test-one'; answer = null;
  fs.writeFileSync(keyFile, secret);
  fs.rmSync(lookups, { force: true });
  writeConfig();
});
after(async () => { fake.close(); await server.stop(); });

const blocks = data => data.messages.flatMap(m => m.blocks || []);
const calls = data => blocks(data).filter(b => b.type === 'tool_use');
const results = data => data.messages.flatMap(m => m.toolResults || []);

// ── Rendering data ──────────────────────────────────────────────────────────
test('a Claude session: all turns in order with prompts, replies, tool calls, results, model and tokens', async () => {
  const id = randomUUID();
  const g = randomUUID();
  addTrace(id, 3, 'third', [generation(0, { text: 'Bye.', usage: { input: 5, output: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, total: 132 } })]);
  addTrace(id, 1, 'first', [
    generation(1, { text: 'Two files.' }),
    generation(0, { id: g, calls: [['call-1', 'Bash', { command: 'ls' }]], usage: { input: 1, output: 2, cache_read_input_tokens: 30 } }),
    tool(g, 'call-1', 'Bash', { command: 'ls' }, 'a\nb'),
    { id: randomUUID(), type: 'SPAN', name: 'MCP delta', startTime: at(1), metadata: {} },
  ]);
  addTrace(id, 2, 'second', [generation(0, { text: 'Hello.' })]);

  const { status, json } = await open(id);
  assert.equal(status, 200);
  assert.deepEqual(json.messages.map(m => m.text || (m.toolResults ? m.toolResults[0].content : m.blocks.map(b => b.content || b.name).join())),
    ['first', 'Bash', 'a\nb', 'Two files.', 'second', 'Hello.', 'third', 'Bye.']);
  assert.deepEqual(calls(json)[0], { type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'ls' } });
  assert.deepEqual(results(json), [{ toolUseId: 'call-1', content: 'a\nb', isError: false }]);
  assert.deepEqual(json.messages[1].usage, { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 30, output_tokens: 2 });
  assert.equal(json.messages[1].model, 'model-test');
  assert.equal(json.messages[1].timestamp, at(1, 5), 'written when its tools started');
  assert.deepEqual(json.context, { inputTokens: 5, cacheCreationTokens: 20, cacheReadTokens: 100, outputTokens: 7, total: 125, model: 'model-test' });
  assert.deepEqual([json.version, json.gitBranch, json.langfuse.agent, json.langfuse.turns], ['9.9.9', 'branch-test', 'Claude Code', 3]);
  assert.equal(json.langfuse.url, `${baseUrl}/project/project-test/sessions/${id}`);
  assert.doesNotMatch(json.messages[1]._raw, /noise|what the model saw/);
  assert.ok(requests.every(r => r.startsWith('GET ')), 'read only');
});

test('input, output and metadata may be JSON strings', async () => {
  const id = randomUUID();
  const g = generation(0, { calls: [['call-1', 'Read', { file_path: '/ws/a' }]] });
  const t = tool(g.id, 'call-1', 'Read', { file_path: '/ws/a' }, 'A');
  for (const o of [g, t]) for (const field of ['input', 'output', 'metadata']) if (typeof o[field] !== 'string') o[field] = JSON.stringify(o[field]);
  addTrace(id, 1, '', [t, generation(1, { text: 'Read it.' }), g], { input: '{"role":"user","content":"go"}', metadata: '{"turn_number":1,"cli_version":"9.9.9"}' });
  const { json } = await open(id);
  assert.equal(json.messages[0].text, 'go');
  assert.deepEqual(calls(json), [{ type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: '/ws/a' } }]);
  assert.equal(results(json)[0].content, 'A');
  assert.equal(json.version, '9.9.9');
});

test('a message sent twice is shown once, also when the copy lands in the next turn', async () => {
  const id = randomUUID();
  const [a, b, c, d] = [0, 1, 2, 3].map(() => randomUUID());
  const late = { startTime: at(50), endTime: at(50) }; // copies carry the time of sending
  addTrace(id, 1, 'go', [
    generation(0, { id: a, calls: [['c2', 'Bash', { command: 'two' }]], usage: { input: 9, output: 1 } }),
    tool(a, 'c2', 'Bash', { command: 'two' }, 'II'),
    generation(1, { id: b, text: 'Running both.', calls: [['c1', 'Bash', { command: 'one' }], ['c2', 'Bash', { command: 'two' }]] }),
    tool(b, 'c1', 'Bash', { command: 'one' }, 'I', late), tool(b, 'c2', 'Bash', { command: 'two' }, 'II', late),
    generation(2, { id: c, calls: [['skill', 'Skill', { skill: 'tidy' }]], usage: { input: 9, output: 1 } }),
    tool(c, 'skill', 'Skill', { skill: 'tidy' }, 'Launching skill: tidy'),
  ]);
  addTrace(id, 2, 'Base directory for this skill: /ws/skills/tidy\n\n# Tidy', [
    generation(0, { id: d, text: 'Tidying.', calls: [['skill', 'Skill', { skill: 'tidy' }]] }),
    tool(d, 'skill', 'Skill', { skill: 'tidy' }, 'Launching skill: tidy', late),
    generation(1, { text: 'Done.' }),
  ]);
  const { json } = await open(id);
  const replies = json.messages.filter(m => m.type === 'assistant');
  assert.deepEqual(replies.map(m => m.blocks.map(x => x.content || x.id)), [['Running both.', 'c1', 'c2'], ['Tidying.', 'skill'], ['Done.']]);
  assert.deepEqual([replies[0].usage.input_tokens, replies[0].timestamp], [9, at(1, 5)]);
  assert.deepEqual(results(json).map(r => r.content), ['I', 'II', 'Launching skill: tidy']);
  assert.deepEqual(json.messages.find(m => m.skill).skill, { name: 'tidy' }, 'the skill body folds');
});

test('tool results: content blocks, images, errors and output the API has already decoded', async () => {
  const id = randomUUID();
  const outputs = [
    [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }],
    '[{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}}]',
    '[{"type": "image", "source": {"type": "base64", "data": "iVBORw0KG\n…[truncated, 141636 chars total]',
    'Exit code 2\nno such file', '<tool_use_error>File has not been read yet', 'Exit code 0 is fine',
    { state: 'open' }, null,
  ];
  const g = randomUUID();
  addTrace(id, 1, 'go', [
    generation(0, { id: g, calls: outputs.map((_, i) => [`c${i}`, 'Bash', { command: String(i) }]) }),
    ...outputs.map((output, i) => tool(g, `c${i}`, 'Bash', { command: String(i) }, output)),
  ]);
  const { json } = await open(id);
  assert.deepEqual(results(json).map(r => [r.content, r.isError]), [
    ['one\ntwo', false], ['', false], ['[image: not kept in Langfuse]', false],
    ['Exit code 2\nno such file', true], ['<tool_use_error>File has not been read yet', true], ['Exit code 0 is fine', false],
    ['{\n  "state": "open"\n}', false],
  ], 'a call without output has no result');
  assert.deepEqual(results(json)[1].images, [{ src: 'data:image/png;base64,iVBORw0KGgo=', mediaType: 'image/png' }]);
});

test('a Codex session: shell input, exit codes, cached tokens counted inside the input, no made-up window', async () => {
  const id = randomUUID();
  const g = randomUUID();
  addTrace(id, 1, 'go', [
    generation(0, { id: g, text: 'Looking.', calls: [['c1', 'exec', 'ls /ws'], ['c2', 'exec_command', { cmd: 'pwd' }]], usage: { input: 10, output: 5, cache_read_input_tokens: 90 } }),
    tool(g, 'c1', 'exec', 'ls /ws', '{"output":"nope","metadata":{"exit_code":1}}'),
    tool(g, 'c2', 'exec_command', { cmd: 'pwd' }, '/ws'),
  ], { name: 'Codex - Turn 1', tags: ['codex'] });
  const { json } = await open(id);
  assert.deepEqual([json.isCodex, json.langfuse.agent], [true, 'Codex']);
  assert.deepEqual(calls(json).map(c => c.input.command), ['ls /ws', 'pwd']);
  assert.deepEqual(results(json).map(r => [r.content, r.isError]), [['nope', true], ['/ws', false]]);
  assert.deepEqual(json.context, { total: 105, window: null, inputTokens: 100, cachedInputTokens: 90, outputTokens: 5, model: 'model-test' });
});

test('an Antigravity session: its own tool arguments, parallel results in call order', async () => {
  const id = randomUUID();
  const g = generation(0, { calls: [['1-0', 'read_file', { Path: '/ws/a' }], ['1-1', 'run_command', { CommandLine: 'ls' }]] });
  g.output.unattributed_results = ['Created At: x\nCompleted At: y\nA', 'files'];
  addTrace(id, 1, 'go', [g, tool(g.id, '1-0', 'read_file', { Path: '/ws/a' }, null), tool(g.id, '1-1', 'run_command', { CommandLine: 'ls' }, null)], { tags: ['antigravity'] });
  const { json } = await open(id);
  assert.equal(json.isAntigravity, true);
  assert.deepEqual([calls(json)[0].input.file_path, calls(json)[1].input.command], ['/ws/a', 'ls']);
  assert.deepEqual(results(json).map(r => [r.toolUseId, r.content]), calls(json).map((c, i) => [c.id, ['A', 'files'][i]]));
});

test('a revised turn replaces the earlier one; a turn without generations yet shows its last reply', async () => {
  const id = randomUUID();
  const same = { timestamp: at(1), tags: ['codex'] };
  addTrace(id, 2, 'go', [generation(0, { text: 'Draft.' }), generation(1, { text: 'Final.' })], same);
  addTrace(id, 1, 'go', [generation(0, { text: 'Draft.' })], same);
  addTrace(id, 3, 'next', []);
  const { json } = await open(id);
  assert.deepEqual(json.messages.map(m => m.text || m.blocks[0].content), ['go', 'Draft.', 'Final.', 'next', 'last reply']);
});

// ── Access ──────────────────────────────────────────────────────────────────
test('a session with any trace of another user is not shown and its contents are not fetched', async () => {
  for (const userId of ['somebody-else', null]) {
    const id = randomUUID();
    requests = [];
    addTrace(id, 1, 'mine', [generation(0, { text: 'ok' })]);
    addTrace(id, 2, 'mine', [generation(0, { text: 'ok' })]);
    addTrace(id, 3, 'private words', [generation(0, { text: 'ok' })], { userId, timestamp: at(0) }); // oldest: on the last page
    for (const url of [`/api/langfuse/transcript/${id}`, `/api/langfuse/status/${id}`]) {
      const { status, json, text } = await server.get(url);
      assert.deepEqual([status, json.code], [403, 'foreign']);
      assert.doesNotMatch(text, /private words|somebody-else/);
    }
    assert.ok(requests.every(r => r === 'GET /api/public/traces'), 'only lists were read');
  }
});

test('only session IDs reach Langfuse', async () => {
  for (const id of ['x', '..%252F..%252Fprojects', '%20', `${randomUUID()}%26userId%3Dother`]) {
    const { status, json } = await open(id);
    assert.deepEqual([status, json.code], [400, 'invalid_id'], id);
  }
  assert.deepEqual([requests, lookupCount()], [[], 0]);
});

// ── The secret key ──────────────────────────────────────────────────────────
test('the key is looked up once, on first use, and again when Langfuse stops accepting it', async () => {
  const id = randomUUID();
  addTrace(id, 1, 'go', [generation(0, { text: 'ok' })]);
  await Promise.all([open(id), open(id)]);
  await open(id);
  assert.equal(lookupCount(), 1);
  secret = 'sk-test-two';
  fs.writeFileSync(keyFile, secret);
  const reopened = await Promise.all([open(id), open(id), open(id)]);
  assert.deepEqual(reopened.map(r => r.status), [200, 200, 200]);
  assert.equal(lookupCount(), 2);

  secret = 'sk-test-three'; // the command still prints the old one
  const { status, json } = await open(id);
  assert.deepEqual([status, json.code, lookupCount()], [502, 'rejected', 3]);
});

test('a failed key lookup says so, does not repeat what the command printed, and can be tried again', async () => {
  const id = randomUUID();
  const command = code => ({ secretKeyCommand: [process.execPath, '-e', code, 'vault-name-test'] });
  for (const [config, message] of [
    [command('console.error("sk-test-leak"); console.log("sk-test-leak"); process.exit(3)'), /failed with exit code 3/],
    [command(''), /printed nothing/],
    [{ secretKeyCommand: ['no-such-program-test'] }, /no-such-program-test.* was not found/],
  ]) {
    writeConfig(config);
    const { status, json, text } = await open(id);
    assert.deepEqual([status, json.code], [502, 'key']);
    assert.match(json.error, message);
    assert.doesNotMatch(text, /sk-test|vault-name-test/);
  }
  assert.deepEqual(requests, []);

  fs.rmSync(keyFile);
  writeConfig();
  assert.equal((await open(id)).json.code, 'key');
  fs.writeFileSync(keyFile, secret);
  assert.equal((await open(id)).json.code, 'no_trace', 'the failure is not remembered');
});

test('the key stays in memory: not in answers, logs or files', async () => {
  const id = randomUUID();
  addTrace(id, 1, 'go', [generation(0, { text: 'ok' })]);
  const texts = [(await open(id)).text, (await server.get(`/api/langfuse/status/${id}`)).text];
  answer = { status: 500, body: { message: 'broken' } };
  texts.push((await open(id)).text, server.output());
  const encoded = Buffer.from(`${PUBLIC_KEY}:${secret}`).toString('base64');
  for (const text of texts) assert.ok(!text.includes(secret) && !text.includes(encoded));
  const files = fs.readdirSync(server.home, { recursive: true, withFileTypes: true }).filter(e => e.isFile());
  assert.deepEqual(files.map(e => e.name).sort(), ['key', 'langfuse.json', 'lookups'], 'explorer wrote no file');
});

// ── Messages instead of a transcript ────────────────────────────────────────
test('no trace, unreachable Langfuse, broken settings: each has its own code and message', async () => {
  const id = randomUUID();
  const expectError = async (status, code, message) => {
    const { status: got, json } = await open(id);
    assert.deepEqual([got, json.code], [status, code]);
    assert.match(json.error, message);
    assert.ok(json.title);
  };
  await expectError(404, 'no_trace', /running agent has none/);
  assert.deepEqual((await server.get(`/api/langfuse/status/${id}`)).json, { revision: null });

  answer = { status: 503, body: {} };
  await expectError(502, 'unreachable', /status 503/);
  answer = { status: 302, body: {} };
  await expectError(502, 'unreachable', /status 302/);
  const closed = http.createServer();
  const port = await listen(closed, '127.0.0.1');
  await new Promise(resolve => closed.close(resolve));
  writeConfig({ baseUrl: `http://127.0.0.1:${port}` });
  await expectError(502, 'unreachable', /connection failed \(ECONNREFUSED\)/);

  writeConfig({ userId: '' });
  await expectError(500, 'config', /"userId" is missing/);
  writeConfig({ secretKeyCommand: 'print key' });
  await expectError(500, 'config', /"secretKeyCommand" must be a list/);
  fs.writeFileSync(configFile(), '{');
  await expectError(500, 'config', /not valid JSON/);
  fs.rmSync(configFile());
  await expectError(404, 'off', /langfuse\.json/);
});

// ── Updates and local files ─────────────────────────────────────────────────
test('the revision changes when a turn arrives or grows; only changed turns are fetched again', async () => {
  const id = randomUUID();
  const revision = async () => (await server.get(`/api/langfuse/status/${id}`)).json.revision;
  const fetched = () => requests.filter(r => r.startsWith('GET /api/public/traces/')).length;
  addTrace(id, 1, 'first', [generation(0, { text: 'one' })]);
  const first = await open(id);
  assert.equal(await revision(), first.json.langfuse.revision);

  const second = addTrace(id, 2, 'second', []);
  const grown = await revision();
  assert.notEqual(grown, first.json.langfuse.revision);
  await open(id);
  assert.equal(fetched(), 2);
  second.observations.push(generation(0, { text: 'two' }));
  assert.notEqual(await revision(), grown);
  assert.deepEqual(blocks((await open(id)).json).map(b => b.content), ['one', 'two']);
  assert.equal(fetched(), 3);
});

test('old links: a local file wins; without one the answer points to Langfuse, unless that is off', async () => {
  const id = randomUUID();
  const searched = {
    [`/api/transcript/-ws-project/${id}`]: ['~/.claude/projects/-ws-project'],
    [`/api/codex/transcript/${id}`]: ['~/.codex/sessions', '~/.codex-personal/sessions'],
    [`/api/antigravity/transcript/${id}`]: ['~/.gemini/antigravity-cli/brain', '~/.gemini/antigravity/brain'],
  };
  const urls = Object.keys(searched);
  fs.mkdirSync(path.join(server.home, '.codex-personal'));
  for (const url of urls) {
    const { status, json } = await server.get(url);
    assert.deepEqual([status, json], [404, { error: 'Not found', searched: searched[url], langfuse: true }], url);
  }
  assert.equal((await server.get('/api/transcript/-ws-project/not-an-id')).json.langfuse, undefined);

  const line = value => `${JSON.stringify(value)}\n`;
  const write = (file, text) => { fs.mkdirSync(path.join(server.home, path.dirname(file)), { recursive: true }); fs.writeFileSync(path.join(server.home, file), text); };
  write(`.claude/projects/-ws-project/${id}.jsonl`, line({ type: 'user', message: { role: 'user', content: 'local' } }));
  write(`.codex-personal/sessions/2026/12/01/rollout-2026-12-01T10-00-00-${id}.jsonl`, line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'local' }] } }));
  write(`.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl`, line({ type: 'USER_INPUT', content: 'local' }));
  addTrace(id, 1, 'copy', [generation(0, { text: 'ok' })]);
  for (const url of urls) assert.equal((await server.get(url)).json.messages[0].text, 'local', url);
  assert.deepEqual([requests, lookupCount()], [[], 0], 'Langfuse is not asked');

  fs.rmSync(configFile());
  assert.deepEqual((await server.get(`/api/codex/transcript/${randomUUID()}`)).json, { error: 'Not found', searched: searched[urls[1]] });
});

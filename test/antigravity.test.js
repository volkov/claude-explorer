const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { test, after } = require('node:test');

const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-transcript-test-'));
after(() => fs.rmSync(fixtureHome, { recursive: true, force: true }));
const cliRoot = path.join(fixtureHome, '.gemini/antigravity-cli');
const desktopRoot = path.join(fixtureHome, '.gemini/antigravity');

// Load the real parser against an isolated home, never the developer's brain.
const parserModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../parser.js'), 'utf8'), {
  module: parserModule,
  process: { env: {} },
  require: name => name === 'os' ? { homedir: () => fixtureHome } : require(name),
});
const { parseAntigravityTranscript, listAntigravitySessions, getAntigravityStatus } = parserModule.exports;

const at = i => `2026-12-10T09:57:${String(i).padStart(2, '0')}Z`;
const prompt = (request, i = 0) => ({
  step_index: i, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(i),
  content: `<USER_REQUEST>\n${request}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-10T10:57:03+01:00.\n</ADDITIONAL_METADATA>`,
});
const turn = (i, extra) => ({
  step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(i),
  model: 'gemini-4-neon-xhigh', input_tokens: 1000 + i, cache_read_tokens: 500, output_tokens: 70, ...extra,
});
const result = (i, output, extra) => ({
  step_index: i, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: at(i),
  content: `Created At: 2026-12-10T10:57:10+01:00\nCompleted At: 2026-12-10T10:57:11+01:00\n${output}`, ...extra,
});

function writeConversation(steps, { root = cliRoot, file = 'transcript_full.jsonl', id = randomUUID() } = {}) {
  const logs = path.join(root, 'brain', id, '.system_generated/logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, file), steps.map(s => JSON.stringify(s)).join('\n') + '\n');
  return id;
}

// Parser values come from another realm (vm); compare them as plain JSON.
const plain = value => JSON.parse(JSON.stringify(value));
const tools = msg => (msg.blocks || []).filter(b => b.type === 'tool_use');
const results = data => data.messages.flatMap(m => m.toolResults || []);

test('tool results pair with their calls in call order, even several calls per turn', async () => {
  const id = writeConversation([
    prompt('Read the briefs.'),
    turn(1, { thinking: 'Start with the briefs.', tool_calls: [
      { name: 'read_file', args: { Path: '/ws/a.md' } },
      { name: 'read_file', args: { Path: '/ws/b.md', StartLine: 10, EndLine: 20 } },
    ] }),
    result(2, 'Showing lines 1-1 of 1\n1: A'),
    result(3, 'Showing lines 10-20 of 40\n10: B'),
    turn(4, { tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls /ws/out', toolSummary: 'List output', WaitMsBeforeAsync: 5000 } }] }),
    result(5, 'Command exited with code 0.\n\nCommand output:\nideas.json'),
    turn(6, { content: 'Done: wrote `out/ideas.json`.' }),
  ]);
  const data = await parseAntigravityTranscript(id);
  const replies = data.messages.filter(m => m.type === 'assistant');
  assert.equal(replies.length, 3);
  assert.deepEqual(Array.from(replies[0].blocks, b => b.type), ['thinking', 'tool_use', 'tool_use']);
  assert.deepEqual(plain(results(data).map(r => [r.toolUseId, r.content])), [
    [tools(replies[0])[0].id, 'Showing lines 1-1 of 1\n1: A'],
    [tools(replies[0])[1].id, 'Showing lines 10-20 of 40\n10: B'],
    [tools(replies[1])[0].id, 'Command exited with code 0.\n\nCommand output:\nideas.json'],
  ], 'the Created At / Completed At header is dropped');
  assert.equal(new Set(Array.from(data.messages.flatMap(tools), b => b.id)).size, 3, 'call ids are unique');
  assert.deepEqual(plain(replies[2].blocks), [{ type: 'text', content: 'Done: wrote `out/ideas.json`.' }]);
  assert.equal(data.isAntigravity, true);
  assert.equal(data.sessionId, id);
  assert.match(data.filePath, /transcript_full\.jsonl$/);
});

test('tool args gain the Claude keys the shared renderer reads; originals stay', async () => {
  const id = writeConversation([
    prompt('Edit.'),
    turn(1, { tool_calls: [
      { name: 'run_command', args: { CommandLine: 'wc -l out/a.md', toolSummary: 'Count lines' } },
      { name: 'write_file', args: { Path: '/ws/out/a.md', Content: '# A', Overwrite: true } },
      { name: 'edit_file', args: { Path: '/ws/out/a.md', Target: '# A', Replacement: '# B' } },
      { name: 'edit_file', args: { Path: '/ws/out/a.md', Edits: [{ Target: 'x', Replacement: 'y' }, { Target: 'p', Replacement: 'q' }] } },
      { name: 'browser_open', args: { Url: 'https://example.com' } },
    ] }),
  ]);
  const [run, write, edit, multi, other] = plain(tools((await parseAntigravityTranscript(id)).messages[2]).map(b => b.input));
  assert.equal(run.command, 'wc -l out/a.md');
  assert.equal(run.description, 'Count lines');
  assert.equal(run.CommandLine, 'wc -l out/a.md');
  assert.deepEqual([write.file_path, write.content, write.Overwrite], ['/ws/out/a.md', '# A', true]);
  assert.deepEqual([edit.file_path, edit.old_string, edit.new_string], ['/ws/out/a.md', '# A', '# B']);
  assert.deepEqual(multi.edits, [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: 'q' }]);
  assert.deepEqual(other, { Url: 'https://example.com' }, 'unknown tools keep their args as they are');
});

test('the prompt is User and the context the CLI appended to it is System', async () => {
  const id = writeConversation([prompt('Write 10 idea cards.'), turn(1, { content: 'OK' })]);
  const data = await parseAntigravityTranscript(id);
  assert.deepEqual(Array.from(data.messages, m => m.type), ['user', 'system', 'assistant']);
  assert.equal(data.messages[0].text, 'Write 10 idea cards.');
  assert.match(data.messages[1].text, /^<ADDITIONAL_METADATA>\nThe current local time is/);
  assert.equal(JSON.parse(data.messages[0]._raw).type, 'USER_INPUT', 'both keep the original line for { } JSON');

  const bare = writeConversation([{ ...prompt(''), content: 'No wrapper here.' }]);
  const bareData = await parseAntigravityTranscript(bare);
  assert.deepEqual(plain(bareData.messages.map(m => [m.type, m.text])), [['user', 'No wrapper here.']]);
});

test('failed steps are error results; a step no call asked for stays visible', async () => {
  const id = writeConversation([
    prompt('Go.'),
    turn(1, { tool_calls: [{ name: 'read_file', args: { Path: '/outside/CANARY.txt' } }] }),
    result(2, 'Encountered error in step execution: user denied permission', { status: 'ERROR', error: 'user denied permission' }),
    result(3, 'Stray step output'),
  ]);
  const data = await parseAntigravityTranscript(id);
  assert.deepEqual(plain(results(data).map(r => [r.content, r.isError])), [['Encountered error in step execution: user denied permission', true]]);
  assert.equal(data.messages.at(-1).type, 'system');
  assert.match(data.messages.at(-1).text, /Stray step output$/);
});

test('a call left without a result does not take the next turn\'s results', async () => {
  const id = writeConversation([
    prompt('Go.'),
    turn(1, { tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 100' } }] }),
    turn(2, { tool_calls: [{ name: 'read_file', args: { Path: '/ws/a.md' } }] }),
    result(3, 'A'),
  ]);
  const data = await parseAntigravityTranscript(id);
  const [first, second] = data.messages.filter(m => m.type === 'assistant');
  assert.deepEqual(plain(results(data).map(r => r.toolUseId)), [tools(second)[0].id]);
  assert.notEqual(tools(first)[0].id, tools(second)[0].id);
});

test('model and context usage: per reply and for the session from the latest reply', async () => {
  const id = writeConversation([
    prompt('Go.'),
    turn(1, { tool_calls: [{ name: 'read_file', args: { Path: '/ws/a.md' } }] }),
    result(2, 'A'),
    turn(3, { model: 'gemini-4-hydrogen-medium', input_tokens: 2842, cache_read_tokens: 120166, output_tokens: 456, content: 'Done' }),
  ]);
  const data = await parseAntigravityTranscript(id);
  const replies = data.messages.filter(m => m.type === 'assistant');
  assert.deepEqual(plain(replies.map(m => m.model)), ['gemini-4-neon-xhigh', 'gemini-4-hydrogen-medium']);
  assert.deepEqual(plain(replies[0].usage), { input_tokens: 1001, cache_read_input_tokens: 500, output_tokens: 70 });
  assert.deepEqual(plain(data.context), {
    inputTokens: 2842, cacheCreationTokens: 0, cacheReadTokens: 120166, outputTokens: 456,
    total: 2842 + 120166, model: 'gemini-4-hydrogen-medium',
  });
  assert.equal(data.model, 'gemini-4-hydrogen-medium');
});

test('without transcript_full.jsonl the cut-down transcript.jsonl is read, its JSON-encoded args decoded', async () => {
  const id = writeConversation([
    prompt('Go.'),
    turn(1, { tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls /ws"', WaitMsBeforeAsync: '5000', Cut: '"[\\n  {\\n   ' } }] }),
  ], { file: 'transcript.jsonl' });
  const data = await parseAntigravityTranscript(id);
  const input = plain(tools(data.messages[2])[0].input);
  assert.deepEqual([input.command, input.WaitMsBeforeAsync, input.Cut], ['ls /ws', 5000, '"[\\n  {\\n   '], 'a truncated value stays as it is');
  assert.match(data.filePath, /logs\/transcript\.jsonl$/);
});

test('only conversation ids resolve — no paths, no unknown ids', async () => {
  for (const id of ['../../../etc', 'not-a-uuid', '', randomUUID()]) {
    assert.equal(await parseAntigravityTranscript(id), null, id);
    assert.deepEqual(plain(await getAntigravityStatus(id)), { isActive: false, mtimeMs: 0 });
  }
});

test('session list: every conversation with a transcript, named from the CLI caches, newest first', async () => {
  fs.rmSync(path.join(fixtureHome, '.gemini'), { recursive: true, force: true });
  const older = writeConversation([{ ...prompt('First   task\nin two lines.'), created_at: '2026-12-10T08:00:00Z' }]);
  const newer = writeConversation([{ ...prompt('Second task.'), created_at: '2026-12-10T09:00:00Z' }]);
  const desktop = writeConversation([{ ...prompt('From the desktop app.'), created_at: '2026-12-10T07:00:00Z' }], { root: desktopRoot });
  fs.mkdirSync(path.join(cliRoot, 'brain', randomUUID()), { recursive: true }); // never got past the prompt box
  fs.mkdirSync(path.join(cliRoot, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(cliRoot, 'cache/conversation_metadata.json'), JSON.stringify({ conversations: {
    [newer]: { summary: { ID: newer, Title: 'Named <run>', Preview: 'Second task.', WorkspaceURIs: ['file:///ws/pack', 'file:///ws/agent%20one'] } },
  } }));
  fs.writeFileSync(path.join(cliRoot, 'cache/last_conversations.json'), JSON.stringify({ '/ws/first': older }));

  const sessions = await listAntigravitySessions();
  assert.deepEqual(plain(sessions.map(s => s.sessionId)), [newer, older, desktop]);
  const [n, o, d] = plain(sessions);
  assert.deepEqual([n.title, n.cwd, n.workspaces], ['Named <run>', null, ['/ws/pack', '/ws/agent one']]);
  assert.deepEqual([o.title, o.preview, o.cwd], [null, 'First task in two lines.', '/ws/first']);
  assert.equal(o.timestamp, '2026-12-10T08:00:00Z');
  assert.equal(d.preview, 'From the desktop app.');
  assert.ok(sessions.every(s => s.fileSize > 0 && s.isActive === true && s.lastModified));

  const data = await parseAntigravityTranscript(older);
  assert.equal(data.cwd, '/ws/first', 'the transcript header knows the launch folder too');
});

// ── Rendering ───────────────────────────────────────────────────────────────
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function viewer(responses = {}) {
  const element = () => ({ innerHTML: '', textContent: '', style: {}, hidden: false, addEventListener() {}, querySelector: () => null });
  const elements = {};
  const context = vm.createContext({
    document: {
      getElementById: id => (elements[id] ||= element()),
      querySelectorAll: () => [],
      documentElement: { setAttribute() {} },
    },
    location: { hash: '' },
    localStorage: { getItem: () => 'dark' },
    requestAnimationFrame() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setInterval() {},
    clearInterval() {},
    fetch: async url => (url in responses ? { ok: true, json: async () => responses[url] } : { ok: false, status: 404 }),
    marked: { setOptions() {}, parse: text => `<p>${text}</p>` },
  });
  context.window = context;
  vm.runInContext(script, context);
  return { context, app: elements.app, elements };
}

test('Antigravity tools render with the matching Claude Code tool view', () => {
  const { context } = viewer();
  const block = (name, input) => ({ name, input });
  assert.equal(context.getToolClass('run_command'), 'bash');
  assert.equal(context.getToolClass('read_file'), 'read');
  assert.equal(context.getToolClass('write_file'), 'write');
  assert.equal(context.getToolClass('edit_file'), 'edit');
  assert.equal(context.getToolClass('exec_command'), 'bash', 'codex shell tools still map to Bash');
  assert.equal(context.getToolDesc(block('run_command', { command: 'ls /ws' })), 'ls /ws');
  assert.equal(context.getToolDesc(block('read_file', { file_path: '/ws/a.md' })), '/ws/a.md');
  assert.equal(context.formatToolInput(block('edit_file', { file_path: '/ws/a.md', edits: [
    { old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: 'q' },
  ] })), 'File: /ws/a.md\n\n--- old ---\nx\n\n--- new ---\ny\n\n--- old ---\np\n\n--- new ---\nq');
  assert.equal(context.formatToolInput(block('Edit', { file_path: '/a', old_string: 'o', new_string: 'n' })),
    'File: /a\n\n--- old ---\no\n\n--- new ---\nn', 'a single Claude Edit renders as before');
});

const agSession = extra => ({
  sessionId: '0123456789abcdef', title: null, preview: 'Write <cards>', cwd: '/ws/agent', workspaces: [],
  timestamp: '2026-12-10T09:00:00Z', lastModified: '2026-12-10T09:30:00Z', fileSize: 4096, isActive: false, ...extra,
});

test('home page: one Antigravity card among the projects, ordered by latest activity', async () => {
  const { context, app } = viewer({
    '/api/projects': [
      { dir: '-a', name: 'newer', sessionCount: 1, lastModified: '2026-12-10T10:00:00Z' },
      { dir: '-b', name: 'older', sessionCount: 2, lastModified: '2026-12-09T10:00:00Z' },
    ],
    '/api/antigravity/sessions': [agSession(), agSession({ lastModified: '2026-12-10T09:45:00Z' })],
  });
  await context.renderProjectList();
  const cards = app.innerHTML.split('<div class="project-card"').slice(1);
  assert.deepEqual(cards.map(c => c.match(/<h3>(.*?)<\/h3>/)[1]), ['newer', 'Antigravity', 'older']);
  assert.ok(cards[1].includes(`location.hash='#/antigravity'`));
  assert.ok(cards[1].includes('<span>2 sessions</span>'));

  const { context: bare, app: bareApp } = viewer({ '/api/projects': [{ dir: '-a', name: 'only', sessionCount: 1, lastModified: '2026-12-10T10:00:00Z' }] });
  await bare.renderProjectList();
  assert.ok(!bareApp.innerHTML.includes('Antigravity'), 'no card when Antigravity is absent or its API fails');
  assert.ok(bareApp.innerHTML.includes('<h3>only</h3>'));
});

test('Antigravity session list: escaped title or prompt, short id, folder, link to the transcript', async () => {
  const { context, app, elements } = viewer({ '/api/antigravity/sessions': [
    agSession({ isActive: true }),
    agSession({ sessionId: 'fedcba9876543210', title: 'Named run', cwd: null, workspaces: ['/ws/pack', '/ws/b'] }),
  ] });
  await context.renderAntigravityList();
  assert.equal(elements.breadcrumb.innerHTML, '<a href="#/">Projects</a><span>/</span>Antigravity');
  const rows = app.innerHTML.split('<div class="session-row"').slice(1);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].includes(`location.hash='#/antigravity/0123456789abcdef'`));
  assert.ok(rows[0].includes('<span class="session-name">Write &lt;cards&gt;</span><span class="session-id">01234567</span> <span class="badge active">'));
  assert.ok(rows[0].includes('<span class="session-path">/ws/agent</span>'));
  assert.ok(rows[1].includes('<span class="session-name">Named run</span>'));
  assert.ok(rows[1].includes('<span class="session-path">/ws/pack, /ws/b</span>'));
});

test('Antigravity transcript: breadcrumb back to the list, resume command, workspaces when no launch folder', async () => {
  const id = '0123456789abcdef';
  const { context, app, elements } = viewer({ [`/api/antigravity/transcript/${id}`]: {
    sessionId: id, slug: 'antigravity 01234567', workspaces: ['/ws/pack', '/ws/agent'], isAntigravity: true, messages: [],
  } });
  await context.renderAntigravityTranscript(id);
  assert.ok(elements.breadcrumb.innerHTML.startsWith('<a href="#/">Projects</a><span>/</span><a href="#/antigravity">Antigravity</a><span>/</span>'));
  assert.ok(elements.breadcrumb.innerHTML.endsWith(`<span class="crumb-session crumb-id" title="${id}">01234567</span>`));
  assert.ok(app.innerHTML.includes(`agy --conversation=${id}`));
  assert.ok(app.innerHTML.includes('<strong>Workspaces:</strong> /ws/pack, /ws/agent'));
});

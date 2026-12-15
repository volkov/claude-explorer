const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { test, after } = require('node:test');

// ── Parser under an isolated home (same approach as codex.test.js) ──────────
const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-context-test-'));
after(() => fs.rmSync(fixtureHome, { recursive: true, force: true }));
const rolloutDir = path.join(fixtureHome, '.codex/sessions/2026/09/05');
fs.mkdirSync(rolloutDir, { recursive: true });

const parserModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../parser.js'), 'utf8'), {
  module: parserModule,
  process: { env: {} },
  require: name => name === 'os' ? { homedir: () => fixtureHome } : require(name),
});
const { parseCodexRollout } = parserModule.exports;

const timestamp = '2026-09-05T01:10:28.000Z';
const WINDOW = 828400;
async function parse(entries) {
  const sessionId = randomUUID();
  fs.writeFileSync(path.join(rolloutDir, `rollout-2026-09-05T01-10-28-${sessionId}.jsonl`), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  return parseCodexRollout(sessionId);
}
const item = payload => ({ timestamp, type: 'response_item', payload });
const turn = { timestamp, type: 'turn_context', payload: { model: 'gpt-test' } };
const prompt = text => item({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const reply = text => item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = id => item({ type: 'function_call', call_id: id, name: 'exec_command', arguments: '{"cmd":"pwd"}' });
const output = id => item({ type: 'function_call_output', call_id: id, output: '/workspace' });
// `sessionTotal` is the cumulative counter; input/output describe one request.
const tokenCount = (sessionTotal, input, out, { cached = 0, reasoning = 0 } = {}) => ({
  timestamp, type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: sessionTotal },
    last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: out, reasoning_output_tokens: reasoning, total_tokens: input + out },
    model_context_window: WINDOW,
  } },
});
const totals = data => Array.from(data.messages.filter(m => m.type === 'assistant'), m => m.context ? m.context.total : null);

test('usage written after the tool outputs belongs to the message that made the calls', async () => {
  const data = await parse([
    turn, prompt('go'),
    reply('Checking.'), call('a'), call('b'), output('a'), output('b'),
    tokenCount(1100, 1000, 100, { cached: 800, reasoning: 40 }),
    reply('Done.'), tokenCount(2400, 1250, 50),
  ]);
  assert.deepEqual(totals(data), [1100, 1300]);
  // Cached and reasoning tokens are part of input/output, not added on top.
  assert.deepEqual({ ...data.messages.find(m => m.type === 'assistant').context }, {
    total: 1100, window: WINDOW,
    inputTokens: 1000, cachedInputTokens: 800, outputTokens: 100, reasoningOutputTokens: 40,
  });
  assert.deepEqual({ ...data.context }, {
    total: 1300, window: WINDOW, model: 'gpt-test',
    inputTokens: 1250, cachedInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 0,
  }, 'the session header shows the latest message');
});

test('a repeat of an earlier event is not credited to the reply that has just started', async () => {
  const data = await parse([
    turn, prompt('go'),
    reply('one'), call('a'), output('a'), tokenCount(1100, 1000, 100),
    reply('two'), call('b'), tokenCount(1100, 1000, 100), output('b'), tokenCount(2500, 1300, 100),
    reply('three'), tokenCount(1100, 1000, 100), tokenCount(4100, 1500, 100),
  ]);
  assert.deepEqual(totals(data), [1100, 1400, 1600]);
});

test('compaction events do not replace or blank the usage of the last message', async () => {
  const before = [turn, prompt('go'), reply('one'), tokenCount(1100, 1000, 100)];
  const compaction = [tokenCount(2300, 1150, 50), { timestamp, type: 'compacted', payload: {} }, tokenCount(2301, 0, 0)];
  const compacted = await parse([...before, ...compaction]);
  assert.deepEqual(totals(compacted), [1100]);
  assert.equal(compacted.context.total, 1100);

  const resumed = await parse([...before, ...compaction, prompt('next'), reply('two'), tokenCount(2621, 300, 20)]);
  assert.deepEqual(totals(resumed), [1100, 320]);
  assert.equal(resumed.context.total, 320);
});

test('a message without its event yet has no usage; the header keeps the latest known one', async () => {
  const running = await parse([
    turn, prompt('go'), reply('one'), call('a'), output('a'), tokenCount(1100, 1000, 100),
    reply('two'), call('b'),
    { timestamp, type: 'event_msg', payload: { type: 'token_count', info: null } },
  ]);
  assert.deepEqual(totals(running), [1100, null]);
  assert.equal(running.context.total, 1100);

  const first = await parse([turn, prompt('go'), reply('one')]);
  assert.deepEqual(totals(first), [null]);
  assert.equal(first.context, null);
});

// ── Rendering ───────────────────────────────────────────────────────────────
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function render(data) {
  const app = { innerHTML: '', querySelector: () => null };
  const context = vm.createContext({
    document: {
      getElementById: id => (id === 'app' ? app : null),
      querySelectorAll: () => [],
      documentElement: { setAttribute() {} },
    },
    localStorage: { getItem: () => 'dark' },
    requestAnimationFrame() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    marked: { setOptions() {}, parse: text => `<p>${text}</p>` },
  });
  context.window = context;
  vm.runInContext(script, context);
  context.renderTranscriptData(data, 'project', 'session');
  return {
    meta: app.innerHTML.match(/<div class="session-meta">[\s\S]*?<\/div>/)?.[0] || '',
    headers: app.innerHTML.match(/<div class="msg-header"><span class="role assistant">[\s\S]*?<\/div>/g),
  };
}

test('codex message headers show the context with the window from the rollout', async () => {
  const { meta, headers } = render(await parse([
    turn, prompt('go'),
    reply('one'), tokenCount(281239, 279743, 1496, { cached: 278528, reasoning: 63 }),
    prompt('next'), reply('two'), tokenCount(1000000, 700000, 1000),
    prompt('more'), reply('three'),
  ]));
  assert.equal(headers.length, 3);
  assert.ok(headers[0].includes('gpt-test &middot; <span class="ctx-usage" title="Context used: 281,239 tokens of 828,400 (34%)'
    + ' — input 279,743 (278,528 cached), output 1,496 (63 reasoning)">281k/828k ctx</span>'), headers[0]);
  assert.ok(headers[1].includes('<span class="ctx-usage warn"'));
  assert.ok(headers[1].includes('>701k/828k ctx</span>'));
  assert.ok(!headers[2].includes('ctx-usage'), 'no label until the usage is known');
  assert.ok(meta.includes('>701k/828k ctx</span>'), 'the header agrees with the latest message');
  assert.ok(meta.includes('input 700,000 (0 cached), output 1,000 (0 reasoning)'));
});

test('claude message headers still count input and cache against the model window', () => {
  const usage = { input_tokens: 10, cache_read_input_tokens: 60000, cache_creation_input_tokens: 3890, output_tokens: 500 };
  const { headers } = render({ messages: [
    { type: 'assistant', model: 'claude-test', usage, blocks: [{ type: 'text', content: 'a' }] },
    { type: 'user', text: 'next' },
    { type: 'assistant', model: 'claude-test', blocks: [{ type: 'text', content: 'b' }] },
  ] });
  assert.ok(headers[0].includes('claude-test &middot; <span class="ctx-usage" title="Context used: 63,900 tokens of 1,000,000 (6%)'
    + ' — input 10, cache read 60,000, cache write 3,890, output 500">63.9k/1M ctx</span>'), headers[0]);
  assert.ok(!headers[1].includes('ctx-usage'));
});

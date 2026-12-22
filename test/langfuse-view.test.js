const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const id = '01234567-89ab-cdef-0123-456789abcdef';

// The page with a fake API: responses[url] is { status?, body } or a promise of it.
function viewer(hash, responses) {
  const element = () => ({ innerHTML: '', textContent: '', style: {}, hidden: false, addEventListener() {}, querySelector: () => null });
  const elements = {};
  const requests = [];
  const timers = new Map();
  let nextTimer = 1;
  const context = vm.createContext({
    document: {
      getElementById: name => (elements[name] ||= element()),
      querySelectorAll: () => [],
      documentElement: { setAttribute() {} },
    },
    location: { hash },
    localStorage: { getItem: () => 'dark' },
    requestAnimationFrame() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
    setInterval(callback, delay) { timers.set(nextTimer, { callback, delay }); return nextTimer++; },
    clearInterval: timer => timers.delete(timer),
    fetch: async url => {
      requests.push(url);
      const { status = 200, body = {} } = (await responses[url]) || { status: 404, body: { error: 'Not found' } };
      return { ok: status === 200, status, json: async () => body };
    },
    marked: { setOptions() {}, parse: text => `<p>${text}</p>` },
  });
  context.window = context;
  vm.runInContext(script, context);
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  return {
    app: elements.app, elements, requests, responses, timers,
    async go(to) { if (to) context.location.hash = to; context.route(); await settle(); },
    async tick() { for (const { callback } of [...timers.values()]) callback(); await settle(); },
  };
}

const transcriptUrl = `/api/langfuse/transcript/${id}`;
const statusUrl = `/api/langfuse/status/${id}`;
const session = (text, extra) => ({ body: {
  sessionId: id, slug: '01234567', isCodex: false, subagents: [], context: null,
  messages: [{ type: 'user', text }, { type: 'assistant', model: 'model-test', blocks: [{ type: 'text', content: 'reply' }] }],
  langfuse: { agent: 'Claude Code', revision: text, url: `https://langfuse.example/project/p/sessions/${id}?a="b"` },
  ...extra,
} });
const problem = (status, code) => ({ status, body: { code, title: `Title <${code}>`, error: `Reason of ${code}` } });

test('#/langfuse/<id>: the transcript, a note that it is a copy and a link to Langfuse', async () => {
  const page = viewer(`#/langfuse/${id}`, { [transcriptUrl]: session('prompt') });
  await page.go();
  assert.match(page.app.innerHTML, /<strong>Langfuse copy<\/strong> of a Claude Code session: without thinking/);
  assert.ok(page.app.innerHTML.includes(`<a href="https://langfuse.example/project/p/sessions/${id}?a=&quot;b&quot;" target="_blank" rel="noopener noreferrer">`));
  assert.match(page.app.innerHTML, /<p>prompt<\/p>[\s\S]*model-test[\s\S]*<p>reply<\/p>/);
  assert.match(page.elements.breadcrumb.innerHTML, /Langfuse session 01234567/);
  assert.equal(page.elements.activeBanner.hidden, true, 'no "Working" pill: Langfuse does not know');
});

test('a Codex copy shows its context without a window it does not know', async () => {
  const context = { total: 105, window: null, inputTokens: 100, cachedInputTokens: 90, outputTokens: 5, model: 'gpt-test' };
  const page = viewer(`#/langfuse/${id}`, { [transcriptUrl]: session('prompt', { isCodex: true, context }) });
  await page.go();
  assert.match(page.app.innerHTML, /title="Context used: 105 tokens — input 100 \(90 cached\), output 5">105 ctx</);
});

test('without a trace the page says why and opens the session when the first turn arrives', async () => {
  const page = viewer(`#/langfuse/${id}`, { [transcriptUrl]: problem(404, 'no_trace'), [statusUrl]: { body: { revision: null } } });
  await page.go();
  assert.match(page.app.innerHTML, /Title &lt;no_trace&gt;[\s\S]*Reason of no_trace[\s\S]*looks again every 15 seconds/);
  assert.doesNotMatch(page.app.innerHTML, /spinner/);
  assert.deepEqual([...page.timers.values()].map(t => t.delay), [15000]);

  await page.tick();
  assert.match(page.app.innerHTML, /Title &lt;no_trace&gt;/);
  page.responses[transcriptUrl] = session('first turn');
  page.responses[statusUrl] = { body: { revision: 'first turn' } };
  await page.tick();
  assert.match(page.app.innerHTML, /<p>first turn<\/p>/);

  // Nothing new: the page stays as it is. A new turn: it is loaded.
  const loads = () => page.requests.filter(url => url === transcriptUrl).length;
  const before = loads();
  await page.tick();
  assert.equal(loads(), before);
  page.responses[transcriptUrl] = session('two turns');
  page.responses[statusUrl] = problem(502, 'unreachable');
  await page.tick();
  assert.match(page.app.innerHTML, /<p>first turn<\/p>/, 'a failed check leaves the transcript alone');
  page.responses[statusUrl] = { body: { revision: 'two turns' } };
  await page.tick();
  assert.match(page.app.innerHTML, /<p>two turns<\/p>/);
});

test('a failed key lookup or an unreachable Langfuse shows the reason and a way to try again', async () => {
  for (const code of ['key', 'unreachable']) {
    const page = viewer(`#/langfuse/${id}`, { [transcriptUrl]: problem(502, code) });
    await page.go();
    assert.ok(page.app.innerHTML.includes(`<h2>Title &lt;${code}&gt;</h2><p>Reason of ${code}</p>`));
    assert.match(page.app.innerHTML, /onclick="route\(\)">Try again</);
    assert.equal(page.timers.size, 0, 'no key lookups behind the scenes');
    page.responses[transcriptUrl] = session('works again');
    await page.go();
    assert.match(page.app.innerHTML, /<p>works again<\/p>/);
  }
});

const oldLinks = [
  ['session', `#/session/-ws-project/${id}`, `/api/transcript/-ws-project/${id}`, `/api/status/-ws-project/${id}`],
  ['codex', `#/codex/${id}`, `/api/codex/transcript/${id}`, `/api/codex/status/${id}`],
  ['antigravity', `#/antigravity/${id}`, `/api/antigravity/transcript/${id}`, `/api/antigravity/status/${id}`],
];
for (const [name, hash, localTranscript, localStatus] of oldLinks) {
  test(`#/${name} link: local file first, then Langfuse, and back when a local file appears`, async () => {
    const local = { body: { sessionId: id, messages: [{ type: 'user', text: 'local file' }] } };
    const present = viewer(hash, { [localTranscript]: local });
    await present.go();
    assert.match(present.app.innerHTML, /<p>local file<\/p>/);
    assert.ok(!present.requests.some(url => url.includes('langfuse')));

    const page = viewer(hash, {
      [localTranscript]: { status: 404, body: { error: 'Not found', langfuse: true } }, [localStatus]: { body: { isActive: false, mtimeMs: 0 } },
      [transcriptUrl]: session('copy'), [statusUrl]: { body: { revision: 'copy' } },
    });
    await page.go();
    assert.match(page.app.innerHTML, /Langfuse copy[\s\S]*<p>copy<\/p>/);
    page.responses[localTranscript] = local;
    page.responses[localStatus] = { body: { isActive: true, mtimeMs: 5 } };
    await page.tick();
    assert.match(page.app.innerHTML, /<p>local file<\/p>/);
    assert.doesNotMatch(page.app.innerHTML, /Langfuse copy/);
  });

  test(`#/${name} link with Langfuse off: the same error as before`, async () => {
    const page = viewer(hash, {});
    await page.go();
    assert.match(page.app.innerHTML, /^<div class="loading">Error loading [\w ]*transcript: API error: 404<\/div>$/);
    assert.deepEqual(page.requests, [localTranscript]);
  });
}

test('a slow answer does not replace the page the user has moved on to', async () => {
  let answer;
  const page = viewer(`#/langfuse/${id}`, {
    [transcriptUrl]: new Promise(resolve => { answer = resolve; }),
    '/api/projects': { body: [] }, '/api/antigravity/sessions': { body: [] },
  });
  await page.go();
  assert.match(page.app.innerHTML, /spinner[\s\S]*Loading from Langfuse/);
  await page.go('#/');
  const projects = page.app.innerHTML;
  answer(session('late'));
  await page.tick();
  assert.equal(page.app.innerHTML, projects);
  assert.equal(page.timers.size, 0);
});

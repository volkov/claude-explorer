const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { test, beforeEach, afterEach } = require('node:test');

let userHome;
beforeEach(() => { userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-homes-test-')); });
afterEach(() => fs.rmSync(userHome, { recursive: true, force: true }));

// The real parser with its own home folder and environment.
function loadParser(env = {}) {
  const parserModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../parser.js'), 'utf8'), {
    module: parserModule,
    process: { env },
    require: name => name === 'os' ? { homedir: () => userHome } : require(name),
  });
  return parserModule.exports;
}

const line = text => `${JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })}\n`;

function writeRollout(home, text) {
  const id = randomUUID();
  const dir = path.join(userHome, home, 'sessions/2026/12/01');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-2026-12-01T10-00-00-${id}.jsonl`);
  fs.writeFileSync(filePath, line(text));
  return { id, filePath };
}

const texts = data => data.messages.flatMap(m => m.blocks.map(b => b.content)).join('|');

test('a session opens from the default home and from the home of another login', async () => {
  const usual = writeRollout('.codex', 'default login');
  const other = writeRollout('.codex-personal', 'other login');
  const { parseCodexRollout } = loadParser();
  const [a, b] = [await parseCodexRollout(usual.id), await parseCodexRollout(other.id)];
  assert.deepEqual([texts(a), a.filePath, a.codexHome], ['default login', usual.filePath, null]);
  assert.deepEqual([texts(b), b.filePath, b.codexHome], ['other login', other.filePath, '~/.codex-personal']);
});

test('a session of another login updates while the agent works', async () => {
  const { id, filePath } = writeRollout('.codex-personal', 'one');
  const { parseCodexRollout, getCodexStatus } = loadParser();
  assert.equal(texts(await parseCodexRollout(id)), 'one');
  const before = await getCodexStatus(id);
  assert.equal(before.isActive, true);

  fs.appendFileSync(filePath, line('two'));
  const later = new Date(before.mtimeMs + 5000);
  fs.utimesSync(filePath, later, later);
  assert.ok((await getCodexStatus(id)).mtimeMs > before.mtimeMs);
  assert.match(texts(await parseCodexRollout(id)), /one\|two/);
});

test('a login that appears while the server runs is found', async () => {
  writeRollout('.codex', 'default login');
  const { parseCodexRollout, getCodexStatus, searchedFolders } = loadParser();
  assert.equal(await parseCodexRollout(randomUUID()), null);
  assert.deepEqual(Array.from(await searchedFolders.codex()), ['~/.codex/sessions']);

  const { id } = writeRollout('.codex-new', 'new login');
  assert.ok((await getCodexStatus(id)).mtimeMs > 0);
  assert.equal(texts(await parseCodexRollout(id)), 'new login');
  assert.deepEqual(Array.from(await searchedFolders.codex()), ['~/.codex/sessions', '~/.codex-new/sessions']);
});

test('homes: the default one, ~/.codex, then logins by name; no files, other folders or second links', async () => {
  for (const dir of ['.codex', '.codex-work', '.codex-personal', '.codexbar', 'custom']) fs.mkdirSync(path.join(userHome, dir));
  fs.writeFileSync(path.join(userHome, '.codex-notes'), '');
  fs.symlinkSync(path.join(userHome, '.codex'), path.join(userHome, '.codex-alias'));
  fs.symlinkSync(path.join(userHome, 'missing'), path.join(userHome, '.codex-broken'));
  const folders = async env => Array.from(await loadParser(env).searchedFolders.codex());

  const logins = ['~/.codex-personal/sessions', '~/.codex-work/sessions'];
  assert.deepEqual(await folders(), ['~/.codex/sessions', ...logins]);
  assert.deepEqual(await folders({ CODEX_HOME: path.join(userHome, 'custom') }), ['~/custom/sessions', '~/.codex/sessions', ...logins]);
  assert.deepEqual(await folders({ CODEX_HOME: path.join(userHome, '.codex-work') }), ['~/.codex-work/sessions', '~/.codex/sessions', '~/.codex-personal/sessions']);
});

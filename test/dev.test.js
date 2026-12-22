// dev.sh: a test copy per checkout. Runs in temporary checkouts, never in this one.
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');

function checkout(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explorer-dev-test-'));
  for (const name of ['dev.sh', 'server.js', 'parser.js', 'langfuse.js', 'public']) {
    fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  }
  // Like the shim of Volta: `node` is a parent of the real one.
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\n"${process.execPath}" "$@"\nexit $?\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` };
  const run = command => new Promise(resolve => {
    execFile(path.join(dir, 'dev.sh'), [command], { env }, (err, stdout, stderr) => {
      resolve({
        code: err ? err.code : 0, stdout, stderr,
        url: stdout.match(/URL: (\S+)/)?.[1], pid: Number(stdout.match(/PID: (\d+)/)?.[1]), log: stdout.match(/Log: (.+)/)?.[1],
      });
    });
  });
  t.after(async () => { await run('stop'); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, run, statePath: path.join(dir, '.dev', 'state') };
}

const answers = url => fetch(url).then(res => res.status === 200, () => false);
const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('start, status, restart and stop', async t => {
  const { run } = checkout(t);
  assert.match((await run('status')).stdout, /not running/);

  const started = await run('start');
  assert.equal(started.code, 0, started.stderr);
  assert.ok(await answers(started.url), 'answers as soon as start returns');
  assert.match(fs.readFileSync(started.log, 'utf8'), /running at/);

  for (const command of ['start', 'status']) {
    const { url, pid, log } = await run(command);
    assert.deepEqual({ url, pid, log }, { url: started.url, pid: started.pid, log: started.log }, command);
  }

  const restarted = await run('restart');
  assert.equal(restarted.url, started.url, 'an open page keeps working');
  assert.notEqual(restarted.pid, started.pid);
  assert.equal(isAlive(started.pid), false);
  assert.ok(await answers(restarted.url));

  assert.equal((await run('stop')).code, 0);
  assert.equal(await answers(restarted.url), false);
  assert.match((await run('status')).stdout, /not running/);
  assert.equal((await run('stop')).code, 0, 'nothing to stop is fine');
});

test('copies of two checkouts do not affect each other', async t => {
  const [a, b] = [checkout(t), checkout(t)];
  const [startedA, startedB] = await Promise.all([a.run('start'), b.run('start')]);
  assert.notEqual(startedA.url, startedB.url);
  await a.run('restart');
  await a.run('stop');
  assert.ok(await answers(startedB.url));
  assert.equal((await b.run('status')).pid, startedB.pid);
});

test('stop leaves alone a process that got the PID of an earlier copy', async t => {
  const { run, statePath } = checkout(t);
  await run('start');
  await run('stop');
  const other = spawn('sleep', ['60']);
  t.after(() => other.kill());
  const [, port, started] = fs.readFileSync(statePath, 'utf8').split('\n');
  fs.writeFileSync(statePath, `${other.pid}\n${port}\n${started.replace(/\d{4}$/, '2001')}\n`);
  assert.match((await run('stop')).stdout, /not running/);
  assert.ok(isAlive(other.pid));
});

test('a server that does not start is reported with its log', async t => {
  const { dir, run } = checkout(t);
  fs.writeFileSync(path.join(dir, 'server.js'), 'throw new Error("broken change");');
  const { code, stderr } = await run('start');
  assert.equal(code, 1);
  assert.match(stderr, /did not start[\s\S]*broken change/);
  assert.match((await run('status')).stdout, /not running/);
});

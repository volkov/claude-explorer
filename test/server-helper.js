// Starts the real server.js on a free port with an isolated home folder.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const listen = (server, host) => new Promise((resolve, reject) => {
  server.once('error', reject).listen(0, host, () => resolve(server.address().port));
});

async function freePort() {
  const probe = net.createServer();
  const port = await listen(probe, '127.0.0.1');
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function startServer({ home = fs.mkdtempSync(path.join(os.tmpdir(), 'explorer-server-test-')) } = {}) {
  const port = await freePort();
  const env = { ...process.env, HOME: home, USERPROFILE: home, PORT: String(port) };
  delete env.CODEX_HOME;
  const child = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env });
  let output = '';
  await new Promise((resolve, reject) => {
    const onData = chunk => {
      output += chunk;
      // One line per address it listens on.
      if (output.split('running at').length > 2 || /No IPv6/.test(output)) resolve();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', code => reject(new Error(`server exited with ${code}: ${output}`)));
  });
  return {
    port, home,
    output: () => output,
    get: async url => {
      const res = await fetch(`http://localhost:${port}${url}`);
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) };
    },
    stop: () => new Promise(resolve => {
      child.removeAllListeners('exit');
      child.once('exit', () => { fs.rmSync(home, { recursive: true, force: true }); resolve(); });
      child.kill();
    }),
  };
}

module.exports = { listen, startServer };

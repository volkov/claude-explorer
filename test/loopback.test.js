const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const { test, before, after } = require('node:test');
const { listen, startServer } = require('./server-helper');

let server;
before(async () => { server = await startServer(); });
after(() => server.stop());

function request(host, { path = '/', hostHeader } = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host, port: server.port, path, headers: hostHeader === undefined ? {} : { Host: hostHeader } }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; }).on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function canConnect(host, port) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    const done = answer => { socket.destroy(); resolve(answer); };
    socket.setTimeout(1000, () => done(false)).on('connect', () => done(true)).on('error', () => done(false));
  });
}

test('localhost answers on both loopback addresses', async () => {
  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    assert.equal((await request(host)).status, 200, host);
  }
});

test('other addresses of this machine do not answer', async t => {
  const address = Object.values(os.networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)?.address;
  if (!address) return t.skip('no network address besides loopback');
  // A server on all interfaces is the control: a firewall must not make this pass.
  const control = net.createServer();
  const controlPort = await listen(control, '0.0.0.0');
  const reachable = await canConnect(address, controlPort);
  control.close();
  if (!reachable) return t.skip('this machine cannot connect to its own network address');
  assert.equal(await canConnect(address, server.port), false);
});

test('a Host that is not loopback is refused on every route (DNS rebinding)', async () => {
  const { port } = server;
  for (const hostHeader of ['evil.example', `evil.example:${port}`, `127.0.0.1.evil.example:${port}`, `localhost.evil.example:${port}`, `192.168.1.10:${port}`, '0.0.0.0']) {
    for (const path of ['/', '/api/projects', '/api/transcript/-p/x', '/api/langfuse/status/x']) {
      const { status, body } = await request('127.0.0.1', { path, hostHeader });
      assert.equal(status, 403, `${hostHeader} ${path}`);
      assert.doesNotMatch(body, /<html|\{/, 'nothing but the refusal');
    }
  }
  // HTTP/1.0 may leave the header out altogether.
  const bare = await new Promise((resolve, reject) => {
    let answer = '';
    net.connect(port, '127.0.0.1', function () { this.write('GET /api/projects HTTP/1.0\r\n\r\n'); })
      .on('data', chunk => { answer += chunk; }).on('end', () => resolve(answer)).on('error', reject);
  });
  assert.match(bare, /^HTTP\/1\.1 403 /);
  for (const hostHeader of [`localhost:${port}`, 'localhost', `LOCALHOST:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
    assert.equal((await request('127.0.0.1', { hostHeader })).status, 200, hostHeader);
  }
});

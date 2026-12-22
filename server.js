const http = require('http');
const fs = require('fs');
const path = require('path');
const {
  listProjects, listSessions, parseTranscript, isSessionActive, getSessionStatus,
  parseCodexRollout, getCodexStatus,
  listAntigravitySessions, parseAntigravityTranscript, getAntigravityStatus,
  searchedFolders,
} = require('./parser');
const langfuse = require('./langfuse');

const PORT = process.env.PORT || 3939;

// Transcripts are private and nothing here asks for a password, so the server
// is reachable from this machine only. Deliberately not configurable. Both
// addresses, because a browser may try either one for "localhost".
const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];

// Another site can point its own domain at 127.0.0.1 (DNS rebinding) and would
// then read the API as its own origin. The Host header still has that domain.
const LOOPBACK_HOST_RE = /^(localhost|127(\.\d{1,3}){3}|\[::1\])(:\d+)?$/i;

// ── Global error handlers — prevent silent crashes ──────────────────
process.on('uncaughtException', (err) => {
  console.error(`[server] Uncaught exception: ${err.stack || err}`);
});

process.on('unhandledRejection', (reason) => {
  console.error(`[server] Unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`);
});

function sendJSON(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function sendHTML(res, filePath) {
  fs.readFile(filePath, 'utf8', (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
}

// No local file in the `searched` folders. `langfuse` tells the page to look for
// the session there; it is absent when Langfuse is not set up.
function sendNoLocalTranscript(res, sessionId, searched) {
  sendJSON(res, { error: 'Not found', searched, langfuse: langfuse.canOpen(sessionId) || undefined }, 404);
}

async function handleRequest(req, res) {
  if (!LOOPBACK_HOST_RE.test(req.headers.host || '')) {
    res.writeHead(403);
    res.end('Forbidden: open this server as localhost');
    return;
  }

  let url, pathname;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
    pathname = decodeURIComponent(url.pathname);
  } catch (e) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  // API routes
  if (pathname === '/api/projects') {
    try {
      const projects = await listProjects();
      sendJSON(res, projects);
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  const sessionsMatch = pathname.match(/^\/api\/sessions\/(.+)$/);
  if (sessionsMatch) {
    try {
      const sessions = await listSessions(sessionsMatch[1]);
      sendJSON(res, sessions);
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  const statusMatch = pathname.match(/^\/api\/status\/([^/]+)\/([^/]+)$/);
  if (statusMatch) {
    try {
      const status = await getSessionStatus(statusMatch[1], statusMatch[2]);
      sendJSON(res, status);
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  const subagentMatch = pathname.match(/^\/api\/transcript\/([^/]+)\/([^/]+)\/subagent\/(.+)$/);
  if (subagentMatch) {
    try {
      const transcript = await parseTranscript(subagentMatch[1], subagentMatch[2], subagentMatch[3]);
      if (!transcript) { sendJSON(res, { error: 'Not found' }, 404); return; }
      sendJSON(res, transcript);
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  const transcriptMatch = pathname.match(/^\/api\/transcript\/([^/]+)\/([^/]+)$/);
  if (transcriptMatch) {
    try {
      const transcript = await parseTranscript(transcriptMatch[1], transcriptMatch[2]);
      if (!transcript) { sendNoLocalTranscript(res, transcriptMatch[2], await searchedFolders.claude(transcriptMatch[1])); return; }
      sendJSON(res, transcript);
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  // Codex rollout transcript (addressed by session_id only — no project dir)
  const codexTranscriptMatch = pathname.match(/^\/api\/codex\/transcript\/([^/]+)$/);
  if (codexTranscriptMatch) {
    try {
      const transcript = await parseCodexRollout(codexTranscriptMatch[1]);
      if (!transcript) { sendNoLocalTranscript(res, codexTranscriptMatch[1], await searchedFolders.codex()); return; }
      sendJSON(res, transcript);
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  const codexStatusMatch = pathname.match(/^\/api\/codex\/status\/([^/]+)$/);
  if (codexStatusMatch) {
    try {
      const status = await getCodexStatus(codexStatusMatch[1]);
      sendJSON(res, status);
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  // Antigravity conversations (addressed by conversation id only — no project dir)
  if (pathname === '/api/antigravity/sessions') {
    try {
      sendJSON(res, await listAntigravitySessions());
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  const antigravityTranscriptMatch = pathname.match(/^\/api\/antigravity\/transcript\/([^/]+)$/);
  if (antigravityTranscriptMatch) {
    try {
      const transcript = await parseAntigravityTranscript(antigravityTranscriptMatch[1]);
      if (!transcript) { sendNoLocalTranscript(res, antigravityTranscriptMatch[1], await searchedFolders.antigravity()); return; }
      sendJSON(res, transcript);
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  const antigravityStatusMatch = pathname.match(/^\/api\/antigravity\/status\/([^/]+)$/);
  if (antigravityStatusMatch) {
    try {
      sendJSON(res, await getAntigravityStatus(antigravityStatusMatch[1]));
    } catch (e) {
      sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  // Sessions that live only in Langfuse (addressed by session id)
  const langfuseMatch = pathname.match(/^\/api\/langfuse\/(transcript|status)\/([^/]+)$/);
  if (langfuseMatch) {
    const [, what, sessionId] = langfuseMatch;
    try {
      sendJSON(res, await (what === 'status' ? langfuse.getStatus(sessionId) : langfuse.getTranscript(sessionId)));
    } catch (e) {
      if (e instanceof langfuse.LangfuseError) sendJSON(res, { code: e.code, title: e.title, error: e.message }, e.status);
      else sendJSON(res, { error: e.message }, 500);
    }
    return;
  }

  // Serve static files or fallback to index.html
  sendHTML(res, path.join(__dirname, 'public', 'index.html'));
}

function listen(host) {
  const server = http.createServer(handleRequest);
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[server] Port ${PORT} is already in use on ${host}. Exiting.`);
      process.exit(1);
    }
    if (host === '::1' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(err.code)) {
      console.log('[server] No IPv6 on this machine, listening on 127.0.0.1 only');
      return;
    }
    console.error(`[server] Server error: ${err.stack || err}`);
  });
  server.listen({ port: PORT, host }, () => {
    console.log(`Claude Transcript Viewer running at http://localhost:${PORT} (${host})`);
  });
}

LOOPBACK_HOSTS.forEach(listen);

const http = require('http');
const fs = require('fs');
const path = require('path');
const {
  listProjects, listSessions, parseTranscript, isSessionActive, getSessionStatus,
  parseCodexRollout, getCodexStatus,
  listAntigravitySessions, parseAntigravityTranscript, getAntigravityStatus,
} = require('./parser');

const PORT = process.env.PORT || 3939;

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

async function handleRequest(req, res) {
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
      if (!transcript) { sendJSON(res, { error: 'Not found' }, 404); return; }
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
      if (!transcript) { sendJSON(res, { error: 'Not found' }, 404); return; }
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
      if (!transcript) { sendJSON(res, { error: 'Not found' }, 404); return; }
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

  // Serve static files or fallback to index.html
  sendHTML(res, path.join(__dirname, 'public', 'index.html'));
}

const server = http.createServer(handleRequest);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[server] Port ${PORT} is already in use. Exiting.`);
    process.exit(1);
  }
  console.error(`[server] Server error: ${err.stack || err}`);
});

server.listen(PORT, () => {
  console.log(`Claude Transcript Viewer running at http://localhost:${PORT}`);
});

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const CLAUDE_DIR = path.join(require('os').homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

// Codex stores each session as a JSONL "rollout" under <home>/sessions,
// bucketed by start date: sessions/YYYY/MM/DD/rollout-<ts>-<session_id>.jsonl.
// The default home is $CODEX_HOME or ~/.codex (matches codex CLI behavior);
// codexHomes() lists the others.
const BUILTIN_CODEX_HOME = path.join(require('os').homedir(), '.codex');
const DEFAULT_CODEX_HOME = process.env.CODEX_HOME || BUILTIN_CODEX_HOME;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Cache resolved session_id -> { home, filePath } so status polling doesn't
// re-walk the trees every 5s. Rollout paths are stable once created.
const codexPathCache = new Map();

// Simple LRU cache with mtime tracking
const cache = new Map();
const cacheMtime = new Map(); // key -> mtimeMs at cache time
const CACHE_MAX = 20;
function cacheSet(key, value, mtimeMs) {
  if (cache.size >= CACHE_MAX) {
    const first = cache.keys().next().value;
    cache.delete(first);
    cacheMtime.delete(first);
  }
  cache.set(key, value);
  if (mtimeMs) cacheMtime.set(key, mtimeMs);
}

const ACTIVE_THRESHOLD_MS = 120000; // 2 minutes — long operations (model
// thinking, long Bash/build/test runs, web fetches, subagents not writing to
// the parent) can go a while without touching the transcript file; a wider
// window keeps the "actively working" indicator from flapping off mid-task.

// Images reach a transcript in two shapes: claude writes API content blocks
// ({type:'image', source:{type:'base64', media_type, data}} or source
// {type:'url', url}) both for pasted screenshots and for image tool results
// (Read on a PNG, browser screenshots, ...); codex writes Responses-API items
// ({type:'input_image', image_url:'data:image/png;base64,...'}). Normalize
// them to { src, mediaType } so the renderer can drop `src` straight into an
// <img>. Only image data URIs and http(s) URLs are accepted — transcript
// content must not be able to smuggle other schemes into the page.
function normalizeImage(block) {
  if (!block || typeof block !== 'object') return null;
  let src = null;
  let mediaType = null;
  const source = block.source;
  if (source && typeof source === 'object') {
    if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
      mediaType = source.media_type || 'image/png';
      src = `data:${mediaType};base64,${source.data}`;
    } else if (source.type === 'url' && typeof source.url === 'string') {
      src = source.url;
    }
  } else if (typeof block.image_url === 'string') {
    src = block.image_url;
  }
  if (!src) return null;
  const dataUri = src.match(/^data:(image\/[^;,]+)[;,]/i);
  if (dataUri) mediaType = mediaType || dataUri[1];
  else if (!/^https?:\/\//i.test(src)) return null;
  return { src, mediaType };
}

function humanProjectName(dirName) {
  // -Users-serg-v-some-project -> some-project
  // The home dir is known, so strip it precisely
  const home = require('os').homedir(); // e.g. /Users/serg-v
  const prefix = home.replace(/\//g, '-'); // -Users-serg-v
  if (dirName.startsWith(prefix + '-')) {
    return dirName.slice(prefix.length + 1);
  }
  if (dirName.startsWith(prefix)) {
    return dirName.slice(prefix.length) || dirName;
  }
  return dirName;
}

async function listProjects() {
  const entries = await fs.promises.readdir(PROJECTS_DIR, { withFileTypes: true });
  const projects = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(PROJECTS_DIR, entry.name);
    const files = await fs.promises.readdir(dirPath);
    const sessions = files.filter(f => f.endsWith('.jsonl') && !f.startsWith('.'));
    if (sessions.length === 0) continue;

    // Get last modified from most recent session file
    let lastModified = 0;
    for (const s of sessions) {
      try {
        const stat = await fs.promises.stat(path.join(dirPath, s));
        if (stat.mtimeMs > lastModified) lastModified = stat.mtimeMs;
      } catch {}
    }

    projects.push({
      dir: entry.name,
      name: humanProjectName(entry.name),
      sessionCount: sessions.length,
      lastModified: new Date(lastModified).toISOString(),
    });
  }

  projects.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
  return projects;
}

async function listSessions(projectDir) {
  const dirPath = path.join(PROJECTS_DIR, projectDir);
  const files = await fs.promises.readdir(dirPath);
  const jsonlFiles = files.filter(f => f.endsWith('.jsonl') && !f.startsWith('.'));
  const sessions = [];

  for (const file of jsonlFiles) {
    const sessionId = file.replace('.jsonl', '');
    const filePath = path.join(dirPath, file);
    const meta = await getSessionMeta(filePath);

    // Count subagents
    let subagentCount = 0;
    const subagentDir = path.join(dirPath, sessionId, 'subagents');
    try {
      const subFiles = await fs.promises.readdir(subagentDir);
      subagentCount = subFiles.filter(f => f.endsWith('.jsonl')).length;
    } catch {}

    const stat = await fs.promises.stat(filePath);
    // A forked skill writes only to its agent-*.jsonl while the parent stays
    // idle; consider those subagent mtimes when deciding if the session is
    // still actively running.
    const maxMtime = await getMaxMtimeForSession(projectDir, sessionId);
    const isActive = (Date.now() - maxMtime) < ACTIVE_THRESHOLD_MS;
    const { title, titleSource } = await readSessionTitle(filePath, stat);

    sessions.push({
      sessionId,
      slug: meta.slug || sessionId.slice(0, 8),
      title,
      titleSource,
      timestamp: meta.timestamp || stat.mtime.toISOString(),
      cwd: meta.cwd,
      version: meta.version,
      model: meta.model,
      gitBranch: meta.gitBranch,
      subagentCount,
      fileSize: stat.size,
      isActive,
    });
  }

  sessions.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return sessions;
}

// Claude Code stamps each assistant entry with the reasoning effort it ran at:
// `perTurnEffort` is what that turn actually used, `effort` the session setting
// (older versions write only the latter).
function claudeEffort(obj) {
  return obj.perTurnEffort || obj.effort || undefined;
}

// Claude Code names a session two ways and records both as their own transcript
// entries: `/rename` writes {type:'custom-title', customTitle}, and the title
// it generates itself from the first exchange lands as {type:'ai-title',
// aiTitle}. Both are re-appended on every turn (alongside an 'agent-name' twin
// of the custom title), so the latest entry of each kind is the current one.
// A custom title always beats the generated one; a cleared one ("") falls back.
function titleEntry(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.type === 'custom-title') return { source: 'custom', name: obj.customTitle };
  if (obj.type === 'ai-title') return { source: 'ai', name: obj.aiTitle };
  return null;
}

function titleTracker() {
  const latest = { custom: '', ai: '' };
  return {
    // Returns true when the entry was a title entry (callers skip it as a message).
    note(obj) {
      const entry = titleEntry(obj);
      if (!entry) return false;
      latest[entry.source] = typeof entry.name === 'string' ? entry.name.trim() : '';
      return true;
    },
    result() {
      for (const source of ['custom', 'ai']) {
        if (latest[source]) return { title: latest[source], titleSource: source };
      }
      return { title: null, titleSource: null };
    },
  };
}

// The session list wants the title without parsing whole transcripts (megabytes
// each). Title entries sit near the end of the file because they are rewritten
// every turn, so read the tail and widen only when nothing turns up. A cut can
// land inside the rename burst (custom-title, ai-title, agent-name written
// back-to-back) and hide the custom title while exposing the generated one, so
// a hit right after the cut also widens. Results are cached per file by
// mtime/size — listing a project must not re-read every tail on each visit.
const TITLE_TAIL_BYTES = 64 * 1024;
const TITLE_CACHE_MAX = 1000;
const titleCache = new Map(); // filePath -> { mtimeMs, size, value }

async function readTail(filePath, size, bytes) {
  const start = Math.max(0, size - bytes);
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    return { start, text: buf.toString('utf8', 0, bytesRead) };
  } finally {
    await fh.close();
  }
}

async function readSessionTitle(filePath, stat) {
  const cached = titleCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;

  let value = { title: null, titleSource: null };
  for (let bytes = TITLE_TAIL_BYTES; ; bytes *= 4) {
    const { start, text } = await readTail(filePath, stat.size, bytes);
    const lines = text.split('\n');
    if (start > 0) lines.shift(); // partial first line
    const titles = titleTracker();
    let firstHit = -1;
    lines.forEach((line, i) => {
      if (!line.includes('"type":"custom-title"') && !line.includes('"type":"ai-title"')) return;
      let obj;
      try { obj = JSON.parse(line); } catch { return; }
      if (titles.note(obj) && firstHit < 0) firstHit = i;
    });
    value = titles.result();
    const splitBurst = start > 0 && firstHit >= 0 && firstHit < 2;
    if (start === 0 || (value.title && !splitBurst)) break;
  }

  if (titleCache.size >= TITLE_CACHE_MAX) titleCache.delete(titleCache.keys().next().value);
  titleCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

async function getSessionMeta(filePath) {
  return new Promise((resolve) => {
    const meta = {};
    let lineCount = 0;
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream });

    rl.on('line', (line) => {
      if (lineCount++ > 20) { rl.close(); stream.destroy(); return; }
      try {
        const obj = JSON.parse(line);
        if (!meta.sessionId && obj.sessionId) meta.sessionId = obj.sessionId;
        if (!meta.slug && obj.slug) meta.slug = obj.slug;
        if (!meta.timestamp && obj.timestamp) meta.timestamp = obj.timestamp;
        if (!meta.cwd && obj.cwd) meta.cwd = obj.cwd;
        if (!meta.version && obj.version) meta.version = obj.version;
        if (!meta.gitBranch && obj.gitBranch) meta.gitBranch = obj.gitBranch;
        if (!meta.model && obj.message?.model) meta.model = obj.message.model;
      } catch {}
    });

    rl.on('close', () => resolve(meta));
    rl.on('error', () => resolve(meta));
  });
}

// Read the first non-empty line of a JSONL file (used to peek at a subagent's
// first message timestamp without parsing the whole file).
function readFirstLine(filePath) {
  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream });
    let firstLine = null;
    rl.on('line', (line) => {
      if (firstLine !== null) return;
      firstLine = line;
      rl.close();
      stream.destroy();
    });
    rl.on('close', () => resolve(firstLine));
    rl.on('error', () => resolve(null));
  });
}

// Compute the max mtime across the parent transcript file and all subagent
// JSONL files in its subagents/ directory. Used to invalidate cache and for
// active-polling status when forked skills/subagents update their own files
// without touching the parent.
async function getMaxMtimeForSession(projectDir, sessionId) {
  let maxMtime = 0;
  const parentPath = path.join(PROJECTS_DIR, projectDir, `${sessionId}.jsonl`);
  try {
    const stat = await fs.promises.stat(parentPath);
    if (stat.mtimeMs > maxMtime) maxMtime = stat.mtimeMs;
  } catch {}
  const subagentsDir = path.join(PROJECTS_DIR, projectDir, sessionId, 'subagents');
  try {
    const files = await fs.promises.readdir(subagentsDir);
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      try {
        const stat = await fs.promises.stat(path.join(subagentsDir, f));
        if (stat.mtimeMs > maxMtime) maxMtime = stat.mtimeMs;
      } catch {}
    }
  } catch {}
  return maxMtime;
}

// Loading a skill (a Skill tool call or a user-typed /skill command) appends the
// whole skill body to the transcript as a meta user message. Tag those so the
// viewer can fold them to "Loaded skill <name>" instead of rendering pages of
// instructions as a User prompt. Detection is deliberately narrow: only meta
// messages that reference a Skill tool_use or start with the skill preamble
// qualify — other meta messages (reminders, caveats, images) stay as they are.
const SKILL_BODY_RE = /^\s*Base directory for this skill:\s*(\S+)/;
const SLASH_COMMAND_RE = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;

function tagSkillLoads(messages, toolUseBlocks) {
  // Name of the nearest preceding trigger (Skill call or /command). Older
  // transcripts lack sourceToolUseID, and /commands never have one.
  let lastSkillName = null;
  for (const msg of messages) {
    if (msg.type === 'assistant') {
      for (const block of msg.blocks || []) {
        if (block.type === 'tool_use' && (block.name || '').toLowerCase() === 'skill') {
          lastSkillName = (block.input && block.input.skill) || null;
        }
      }
      continue;
    }
    if (msg.type !== 'user' || !msg.text) continue;
    if (!msg.isMeta) {
      const command = msg.text.match(SLASH_COMMAND_RE);
      if (command) lastSkillName = command[1];
      continue;
    }
    const source = msg.sourceToolUseId ? toolUseBlocks.get(msg.sourceToolUseId) : null;
    const fromSkillTool = !!source && (source.name || '').toLowerCase() === 'skill';
    const body = msg.text.match(SKILL_BODY_RE);
    if (!fromSkillTool && !body) continue;
    const name = (fromSkillTool && source.input && source.input.skill)
      || lastSkillName
      || (body && path.basename(body[1]))
      || 'skill';
    msg.skill = { name };
  }
}

async function parseTranscript(projectDir, sessionId, agentId) {
  const cacheKey = `${projectDir}/${sessionId}/${agentId || 'main'}`;

  let filePath;
  if (agentId) {
    filePath = path.join(PROJECTS_DIR, projectDir, sessionId, 'subagents', `agent-${agentId}.jsonl`);
  } else {
    filePath = path.join(PROJECTS_DIR, projectDir, `${sessionId}.jsonl`);
  }

  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return null;
  }

  // For the parent transcript, also consider subagent file mtimes — a forked
  // skill writes to its agent-*.jsonl while the parent stays idle, so we must
  // re-parse to surface fresh subagent links even if the parent didn't change.
  const cacheMtimeRef = agentId ? stat.mtimeMs : await getMaxMtimeForSession(projectDir, sessionId);

  // Use cache only if nothing relevant has been modified since last parse
  if (cache.has(cacheKey) && cacheMtime.has(cacheKey) && cacheMtime.get(cacheKey) >= cacheMtimeRef) {
    return cache.get(cacheKey);
  }

  const messages = [];
  const toolUseToAgent = new Map(); // tool_use_id -> agentId
  const toolUseBlocks = new Map(); // tool_use_id -> tool_use block reference
  let sessionMeta = {};
  // Context tracking: the last assistant usage tells how full the context
  // window currently is (input + cache read + cache creation = what was sent
  // to the API on that request). Post-compaction requests reflect the smaller
  // context automatically, so no compact-marker handling is needed.
  let lastUsage = null;
  let lastUsageModel = null;
  // Reasoning effort of the latest assistant turn on this transcript's own
  // chain (Claude Code can change it mid-session via /effort).
  let lastEffort = null;
  // Session name: /rename or the automatically generated title.
  const titles = titleTracker();

  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream });

    rl.on('line', (line) => {
      let obj;
      try { obj = JSON.parse(line); } catch { return; }

      // Skip noise
      if (obj.type === 'progress') return;
      if (obj.type === 'file-history-snapshot') return;
      if (obj.type === 'system') return;
      if (obj.type === 'last-prompt') return;
      if (titles.note(obj)) return;

      // Extract session metadata incrementally (field by field)
      // This ensures metadata is captured even when queue-operation
      // entries appear before user/assistant messages
      if (obj.sessionId && !sessionMeta.sessionId) sessionMeta.sessionId = obj.sessionId;
      if (obj.slug && !sessionMeta.slug) sessionMeta.slug = obj.slug;
      if (obj.cwd && !sessionMeta.cwd) sessionMeta.cwd = obj.cwd;
      if (obj.version && !sessionMeta.version) sessionMeta.version = obj.version;
      if (obj.gitBranch && !sessionMeta.gitBranch) sessionMeta.gitBranch = obj.gitBranch;
      if (obj.message?.model && !sessionMeta.model) sessionMeta.model = obj.message.model;

      // Queue operations — track subagent spawning
      if (obj.type === 'queue-operation' && obj.operation === 'enqueue') {
        try {
          const content = typeof obj.content === 'string' ? JSON.parse(obj.content) : obj.content;
          if (content.task_id && content.tool_use_id) {
            toolUseToAgent.set(content.tool_use_id, content.task_id);
          }
        } catch {}
        return;
      }

      if (obj.type !== 'user' && obj.type !== 'assistant') return;

      const msg = {
        uuid: obj.uuid,
        parentUuid: obj.parentUuid,
        type: obj.type,
        timestamp: obj.timestamp,
        role: obj.message?.role || obj.type,
        model: obj.message?.model,
        effort: claudeEffort(obj),
        isSidechain: obj.isSidechain,
        agentId: obj.agentId,
        _raw: line,
      };

      // Also check toolUseResult for agentId mapping
      if (obj.toolUseResult && obj.toolUseResult.agentId) {
        const content = obj.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_result' && block.tool_use_id) {
              toolUseToAgent.set(block.tool_use_id, obj.toolUseResult.agentId);
            }
          }
        }
      }

      const content = obj.message?.content;

      if (msg.type === 'assistant') {
        msg.blocks = [];
        if (msg.effort && (agentId || !obj.isSidechain)) lastEffort = msg.effort;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'thinking') {
              msg.blocks.push({ type: 'thinking', content: block.thinking });
            } else if (block.type === 'text') {
              msg.blocks.push({ type: 'text', content: block.text });
            } else if (block.type === 'tool_use') {
              const toolBlock = {
                type: 'tool_use',
                id: block.id,
                name: block.name,
                input: block.input,
              };
              msg.blocks.push(toolBlock);
              toolUseBlocks.set(block.id, toolBlock);
            }
          }
        } else if (typeof content === 'string') {
          msg.blocks = [{ type: 'text', content }];
        }
        if (obj.message?.usage) {
          msg.usage = obj.message.usage;
          // Track the freshest usage on this transcript's own context chain.
          // In the parent transcript, sidechain messages belong to subagent
          // contexts — skip them; in a subagent file every line is its own.
          if (agentId || !obj.isSidechain) {
            const u = obj.message.usage;
            const total = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
            if (total > 0) {
              lastUsage = u;
              lastUsageModel = obj.message.model || null;
            }
          }
        }
      } else if (msg.type === 'user') {
        msg.toolResults = [];
        msg.text = null;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_result') {
              let resultText = '';
              const images = [];
              if (typeof block.content === 'string') {
                resultText = block.content;
              } else if (Array.isArray(block.content)) {
                const parts = [];
                for (const c of block.content) {
                  if (c && c.type === 'image') {
                    const img = normalizeImage(c);
                    if (img) images.push(img);
                  } else {
                    parts.push((c && c.text) || '');
                  }
                }
                resultText = parts.join('\n');
              }
              const tr = {
                toolUseId: block.tool_use_id,
                content: resultText,
                isError: block.is_error || false,
              };
              if (images.length) tr.images = images;
              // Preserve structured tool result data (e.g. TodoWrite oldTodos/newTodos)
              if (obj.toolUseResult && typeof obj.toolUseResult === 'object') {
                if (obj.toolUseResult.oldTodos || obj.toolUseResult.newTodos) {
                  tr.todos = {
                    oldTodos: obj.toolUseResult.oldTodos || [],
                    newTodos: obj.toolUseResult.newTodos || [],
                  };
                }
              }
              msg.toolResults.push(tr);
            } else if (block.type === 'text') {
              msg.text = (msg.text || '') + block.text;
            } else if (block.type === 'image') {
              // Pasted screenshot; may be the whole prompt (no text at all).
              const img = normalizeImage(block);
              if (img) (msg.images = msg.images || []).push(img);
            }
          }
        } else if (typeof content === 'string') {
          msg.text = content;
        }
        // Claude Code marks injected context (skill bodies, caveats, reminders)
        // as meta; an injected skill body also points back at its Skill call.
        if (obj.isMeta) msg.isMeta = true;
        if (obj.sourceToolUseID) msg.sourceToolUseId = obj.sourceToolUseID;
      }

      messages.push(msg);
    });

    rl.on('close', async () => {
      // List available subagents first (needed for link validation)
      const subagentsDir = path.join(PROJECTS_DIR, projectDir, sessionId, 'subagents');
      let subagents = [];
      const validAgentIds = new Set();
      try {
        const files = fs.readdirSync(subagentsDir);
        subagents = files
          .filter(f => f.endsWith('.jsonl'))
          .map(f => {
            const match = f.match(/^agent-(.+)\.jsonl$/);
            if (match) { validAgentIds.add(match[1]); return { agentId: match[1], filename: f }; }
            return null;
          })
          .filter(Boolean);
      } catch {}

      // Read each subagent's first-message timestamp so we can fall back to
      // timestamp-proximity matching for forked skills that haven't yet
      // produced a tool_result (which is where the agentId normally arrives).
      // Only needed when rendering the parent transcript.
      const subagentFirstTs = new Map(); // agentId -> first message timestamp (ms)
      if (!agentId) {
        await Promise.all(subagents.map(async (sub) => {
          try {
            const subPath = path.join(subagentsDir, sub.filename);
            const firstLine = await readFirstLine(subPath);
            if (!firstLine) return;
            const obj = JSON.parse(firstLine);
            if (obj && obj.timestamp) {
              subagentFirstTs.set(sub.agentId, new Date(obj.timestamp).getTime());
            }
          } catch {}
        }));
      }

      // Post-process: attach agentId links to tool_use blocks and tool_results
      // Only create links for agentIds that have corresponding files
      for (const [toolUseId, agId] of toolUseToAgent) {
        if (!validAgentIds.has(agId)) continue;
        const toolBlock = toolUseBlocks.get(toolUseId);
        if (toolBlock) {
          toolBlock.agentId = agId;
          toolBlock.agentLink = `#/subagent/${projectDir}/${sessionId}/${agId}`;
        }
      }

      // Fallback for in-flight forked skills (and any other context-isolated
      // tool calls): the tool_result with `agentId` only arrives when the
      // skill finishes, so during the run the parent transcript has no link.
      // We can still discover the subagent by matching timestamps — its first
      // message is written milliseconds after the Skill tool_use timestamp.
      if (!agentId && subagentFirstTs.size > 0) {
        const linkedAgentIds = new Set();
        for (const block of toolUseBlocks.values()) {
          if (block.agentId) linkedAgentIds.add(block.agentId);
        }
        // Walk messages in order so we associate each tool_use with the
        // earliest unmatched subagent that started just after it.
        for (const msg of messages) {
          if (msg.type !== 'assistant' || !Array.isArray(msg.blocks)) continue;
          if (!msg.timestamp) continue;
          const blockTime = new Date(msg.timestamp).getTime();
          if (!Number.isFinite(blockTime)) continue;
          for (const block of msg.blocks) {
            if (block.type !== 'tool_use') continue;
            if (block.agentLink) continue;
            const name = (block.name || '').toLowerCase();
            // Only Skill / Task / Agent can spawn a subagent transcript.
            if (name !== 'skill' && name !== 'task' && name !== 'agent') continue;
            let bestId = null;
            let bestDelta = Infinity;
            for (const [agId, firstTs] of subagentFirstTs) {
              if (linkedAgentIds.has(agId)) continue;
              if (!validAgentIds.has(agId)) continue;
              const delta = firstTs - blockTime;
              // Subagent must start AFTER the tool_use; allow up to 30 seconds
              // for the skill to spin up before its first message is written.
              if (delta < 0 || delta > 30000) continue;
              if (delta < bestDelta) { bestDelta = delta; bestId = agId; }
            }
            if (bestId) {
              block.agentId = bestId;
              block.agentLink = `#/subagent/${projectDir}/${sessionId}/${bestId}`;
              linkedAgentIds.add(bestId);
            }
          }
        }
      }

      // Also tag tool results with agent info
      for (const msg of messages) {
        if (msg.toolResults) {
          for (const tr of msg.toolResults) {
            const agId = toolUseToAgent.get(tr.toolUseId);
            if (agId && validAgentIds.has(agId)) {
              tr.agentId = agId;
              tr.agentLink = `#/subagent/${projectDir}/${sessionId}/${agId}`;
            }
          }
        }
      }

      tagSkillLoads(messages, toolUseBlocks);

      const result = {
        ...sessionMeta,
        filePath,
        messages,
        subagents,
        agentId: agentId || null,
        ...titles.result(),
        effort: lastEffort,
        context: lastUsage ? {
          inputTokens: lastUsage.input_tokens || 0,
          cacheCreationTokens: lastUsage.cache_creation_input_tokens || 0,
          cacheReadTokens: lastUsage.cache_read_input_tokens || 0,
          outputTokens: lastUsage.output_tokens || 0,
          total: (lastUsage.input_tokens || 0) + (lastUsage.cache_creation_input_tokens || 0) + (lastUsage.cache_read_input_tokens || 0),
          model: lastUsageModel,
        } : null,
      };

      cacheSet(cacheKey, result, cacheMtimeRef);
      resolve(result);
    });

    rl.on('error', () => resolve(null));
  });
}

async function isSessionActive(projectDir, sessionId, agentId) {
  let mtimeMs = 0;
  if (agentId) {
    const filePath = path.join(PROJECTS_DIR, projectDir, sessionId, 'subagents', `agent-${agentId}.jsonl`);
    try {
      const stat = await fs.promises.stat(filePath);
      mtimeMs = stat.mtimeMs;
    } catch {
      return false;
    }
  } else {
    // For the parent transcript, also count subagent file activity — a forked
    // skill keeps the session "alive" even when the parent file is idle.
    mtimeMs = await getMaxMtimeForSession(projectDir, sessionId);
    if (!mtimeMs) return false;
  }
  return (Date.now() - mtimeMs) < ACTIVE_THRESHOLD_MS;
}

async function getSessionStatus(projectDir, sessionId, agentId) {
  let mtimeMs = 0;
  if (agentId) {
    const filePath = path.join(PROJECTS_DIR, projectDir, sessionId, 'subagents', `agent-${agentId}.jsonl`);
    try {
      const stat = await fs.promises.stat(filePath);
      mtimeMs = stat.mtimeMs;
    } catch {
      return { isActive: false, mtimeMs: 0 };
    }
  } else {
    // Include subagent files: an in-flight forked skill writes to its agent
    // file without touching the parent, so polling must detect that to refresh.
    mtimeMs = await getMaxMtimeForSession(projectDir, sessionId);
    if (!mtimeMs) return { isActive: false, mtimeMs: 0 };
  }
  return {
    isActive: (Date.now() - mtimeMs) < ACTIVE_THRESHOLD_MS,
    mtimeMs,
  };
}

// ── Codex rollout support ──────────────────────────────────────────────
//
// Codex (unlike claude) does not write project-scoped transcripts; a session is
// addressed by a single session_id (== thread_id == the UUID suffix of the
// rollout filename). We locate the rollout by that id and parse its canonical
// `response_item` stream into the SAME shape the claude renderer expects, so the
// existing front-end (messages/blocks/toolResults) is reused verbatim.

// Every Codex home on this machine: the default one, ~/.codex, then the homes of
// other logins (~/.codex-<login>) by name. A home that is a link to an earlier
// one is skipped. Read on every lookup: a login can appear while the server runs.
async function codexHomes() {
  const userHome = require('os').homedir();
  const homes = [DEFAULT_CODEX_HOME, BUILTIN_CODEX_HOME];
  let names = [];
  try { names = await fs.promises.readdir(userHome); } catch {}
  for (const name of names.filter(n => n.startsWith('.codex-')).sort()) {
    const home = path.join(userHome, name);
    try { if ((await fs.promises.stat(home)).isDirectory()) homes.push(home); } catch {}
  }
  const unique = new Map(); // real path -> home
  for (const home of homes) {
    const real = await fs.promises.realpath(home).catch(() => home);
    if (!unique.has(real)) unique.set(real, home);
  }
  return [...unique.values()];
}

// Find the rollout of a session id, <home>/sessions/**/rollout-*-<id>.jsonl, in
// any Codex home: { home, filePath }.
async function findRolloutBySessionId(sessionId) {
  if (!sessionId || !UUID_RE.test(sessionId)) return null;

  const cached = codexPathCache.get(sessionId);
  if (cached) {
    try { await fs.promises.stat(cached.filePath); return cached; } catch { codexPathCache.delete(sessionId); }
  }

  const suffix = `-${sessionId.toLowerCase()}.jsonl`;

  // Walk the tree, newest date buckets first (names sort lexicographically, and
  // YYYY/MM/DD sorts chronologically), so recent sessions resolve fastest.
  async function walk(dir) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch { return null; }
    const names = entries.map(e => e.name).sort().reverse();
    const byName = new Map(entries.map(e => [e.name, e]));
    // Files first (leaf level), then descend into subdirectories.
    for (const name of names) {
      const e = byName.get(name);
      if (e.isFile() && name.startsWith('rollout-') && name.toLowerCase().endsWith(suffix)) {
        return path.join(dir, name);
      }
    }
    for (const name of names) {
      const e = byName.get(name);
      if (e.isDirectory()) {
        const found = await walk(path.join(dir, name));
        if (found) return found;
      }
    }
    return null;
  }

  for (const home of await codexHomes()) {
    const filePath = await walk(path.join(home, 'sessions'));
    if (!filePath) continue;
    const found = { home, filePath };
    codexPathCache.set(sessionId, found);
    return found;
  }
  return null;
}

// Map codex tool payloads to a claude-like tool_use input object so the shared
// front-end tool renderer produces readable output.
function codexToolInput(payload) {
  const name = payload.name || 'tool';
  if (payload.type === 'function_call') {
    let args;
    try { args = JSON.parse(payload.arguments || '{}'); }
    catch { args = { arguments: payload.arguments || '' }; }
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      // exec_command uses `cmd`; expose it as `command` for the Bash-style view.
      if (args.cmd && !args.command) args.command = args.cmd;
      return args;
    }
    return { value: args };
  }
  // custom_tool_call: freeform string input (apply_patch, exec, ...)
  const raw = typeof payload.input === 'string' ? payload.input : '';
  if (name === 'apply_patch') return { patch: raw };
  return { command: raw };
}

// Normalize a tool output payload to { content, isError, images? }.
function codexToolOutput(payload) {
  const out = payload.output;
  if (Array.isArray(out)) {
    // Responses-API content list: input_text parts interleaved with
    // input_image screenshots. Never stringify the latter — that dumps
    // megabytes of base64 into the transcript as text.
    const parts = [];
    const images = [];
    for (const item of out) {
      if (item && item.type === 'input_image') {
        const img = normalizeImage(item);
        if (img) images.push(img);
      } else if (item && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item != null) {
        parts.push(JSON.stringify(item));
      }
    }
    const result = { content: parts.join('\n'), isError: false };
    if (images.length) result.images = images;
    return result;
  }
  if (typeof out !== 'string') return { content: out == null ? '' : JSON.stringify(out), isError: false };
  if (payload.type === 'custom_tool_call_output') {
    try {
      const parsed = JSON.parse(out);
      const content = typeof parsed.output === 'string' ? parsed.output : out;
      const exit = parsed.metadata && parsed.metadata.exit_code;
      return { content, isError: typeof exit === 'number' && exit !== 0 };
    } catch { return { content: out, isError: false }; }
  }
  return { content: out, isError: false };
}

// Codex records setup context as user-role messages. Only classify complete,
// known wrappers so prompts that mention these tags (or follow them) stay User.
function isCodexSetupMessage(text) {
  let remaining = text.trim();
  if (!remaining) return false;
  while (remaining) {
    const block = remaining.match(/^(?:<(recommended_plugins|environment_context|user_instructions)>[\s\S]*?<\/\1>|# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n+\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>)/);
    if (!block) return false;
    remaining = remaining.slice(block[0].length).trimStart();
  }
  return true;
}

// Context usage of one codex request, from a token_count event's info. The
// context is input + output; cached and reasoning tokens are already part of
// those two. Null for the empty event codex writes after a compaction.
function codexContext(info) {
  const u = info.last_token_usage || {};
  const inputTokens = u.input_tokens || 0;
  const outputTokens = u.output_tokens || 0;
  if (inputTokens + outputTokens === 0) return null;
  return {
    total: inputTokens + outputTokens,
    window: info.model_context_window || null,
    inputTokens,
    cachedInputTokens: u.cached_input_tokens || 0,
    outputTokens,
    reasoningOutputTokens: u.reasoning_output_tokens || 0,
  };
}

async function parseCodexRollout(sessionId) {
  const found = await findRolloutBySessionId(sessionId);
  if (!found) return null;
  const { home, filePath } = found;

  let stat;
  try { stat = await fs.promises.stat(filePath); } catch { return null; }

  const cacheKey = `codex/${sessionId}`;
  if (cache.has(cacheKey) && cacheMtime.has(cacheKey) && cacheMtime.get(cacheKey) >= stat.mtimeMs) {
    return cache.get(cacheKey);
  }

  const messages = [];
  const sessionMeta = { sessionId };
  let model = null;
  let effort = null;
  let currentAssistant = null; // open assistant "response" bubble
  // Codex rollouts report context usage (and the model's context window!) in
  // event_msg/token_count entries, one per request. It is written after the
  // request's tool outputs, so it belongs to the latest assistant message even
  // though that bubble is closed by then.
  let lastAssistant = null;
  let lastContext = null; // usage of the latest message that has one, for the header
  const seenTotals = new Set(); // cumulative session totals already handled

  function closeAssistant() { currentAssistant = null; }
  function ensureAssistant(ts) {
    if (!currentAssistant) {
      currentAssistant = { type: 'assistant', role: 'assistant', timestamp: ts, model, effort, blocks: [] };
      messages.push(currentAssistant);
      lastAssistant = currentAssistant;
    }
    return currentAssistant;
  }
  function recordTokenCount(info) {
    // Codex sometimes repeats the previous event once the next reply has
    // started. Every request grows the session total, so a total seen before
    // marks a repeat that must not be credited to the new reply.
    const sessionTotal = info.total_token_usage?.total_tokens;
    if (sessionTotal != null) {
      if (seenTotals.has(sessionTotal)) return;
      seenTotals.add(sessionTotal);
    }
    // A message that already has its usage keeps it: what follows without a
    // reply of its own is the compaction request.
    if (!lastAssistant || lastAssistant.context) return;
    const context = codexContext(info);
    if (context) lastAssistant.context = lastContext = context;
  }

  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream });

    rl.on('line', (line) => {
      let obj;
      try { obj = JSON.parse(line); } catch { return; }
      const ts = obj.timestamp;
      const p = obj.payload || {};

      if (obj.type === 'session_meta') {
        sessionMeta.sessionId = p.id || p.session_id || sessionId;
        if (p.cwd) sessionMeta.cwd = p.cwd;
        if (p.cli_version) sessionMeta.version = `codex ${p.cli_version}`;
        sessionMeta.slug = `codex ${String(sessionMeta.sessionId).slice(0, 8)}`;
        return;
      }
      if (obj.type === 'turn_context') {
        if (p.model) { model = p.model; if (!sessionMeta.model) sessionMeta.model = p.model; }
        // Reasoning effort is per turn; older rollouts only carry it inside
        // collaboration_mode, and some record none at all (model default).
        effort = p.effort || p.collaboration_mode?.settings?.reasoning_effort || null;
        return;
      }
      // event_msg duplicates response_item content in a lossy form — ignore it
      // for rendering, except token_count which carries context usage and the
      // model context window (not present anywhere in the response_item stream).
      if (obj.type === 'event_msg' && p.type === 'token_count' && p.info) {
        recordTokenCount(p.info);
        return;
      }
      if (obj.type !== 'response_item') return;

      const pt = p.type;

      if (pt === 'message') {
        const blocks = Array.isArray(p.content) ? p.content : [];
        const text = blocks.map(b => b.text || '').join('');
        if (p.role === 'assistant') {
          const a = ensureAssistant(ts);
          if (text) a.blocks.push({ type: 'text', content: text });
        } else if (['user', 'developer', 'system'].includes(p.role)) {
          const type = p.role !== 'user' || isCodexSetupMessage(text) ? 'system' : 'user';
          closeAssistant();
          const msg = { type, role: type, timestamp: ts, text, toolResults: [], _raw: line };
          const images = blocks.filter(b => b && b.type === 'input_image').map(normalizeImage).filter(Boolean);
          if (images.length) msg.images = images;
          messages.push(msg);
        }
        return;
      }

      if (pt === 'reasoning') {
        const a = ensureAssistant(ts);
        const summary = Array.isArray(p.summary)
          ? p.summary.map(s => (typeof s === 'string' ? s : (s && s.text) || '')).join('\n').trim()
          : '';
        a.blocks.push({
          type: 'thinking',
          content: summary || '🔒 Reasoning is encrypted by Codex and not available in plaintext.',
        });
        return;
      }

      if (pt === 'function_call' || pt === 'custom_tool_call') {
        const a = ensureAssistant(ts);
        a.blocks.push({ type: 'tool_use', id: p.call_id, name: p.name || 'tool', input: codexToolInput(p) });
        return;
      }

      if (pt === 'function_call_output' || pt === 'custom_tool_call_output') {
        closeAssistant();
        messages.push({
          type: 'user', role: 'user', timestamp: ts, text: null,
          toolResults: [{ toolUseId: p.call_id, ...codexToolOutput(p) }],
        });
        return;
      }
    });

    rl.on('close', () => {
      const context = lastContext ? { ...lastContext, model: sessionMeta.model || model || null } : null;
      // `codex resume` finds the session only when it runs with the same home.
      const codexHome = home === DEFAULT_CODEX_HOME ? null : tildePath(home);
      const result = { ...sessionMeta, filePath, codexHome, messages, subagents: [], agentId: null, isCodex: true, effort, context };
      cacheSet(cacheKey, result, stat.mtimeMs);
      resolve(result);
    });

    rl.on('error', () => resolve(null));
  });
}

async function getCodexStatus(sessionId) {
  const found = await findRolloutBySessionId(sessionId);
  if (!found) return { isActive: false, mtimeMs: 0 };
  try {
    const stat = await fs.promises.stat(found.filePath);
    return { isActive: (Date.now() - stat.mtimeMs) < ACTIVE_THRESHOLD_MS, mtimeMs: stat.mtimeMs };
  } catch {
    return { isActive: false, mtimeMs: 0 };
  }
}

// ── Antigravity support ────────────────────────────────────────────────
//
// The Antigravity CLI (`agy`) keeps every conversation in its "brain" folder,
// addressed by the conversation id alone (like codex, no project dir):
//   ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl
// Each line is one step {step_index, type, source, status, created_at, ...}:
//   USER_INPUT        the prompt: <USER_REQUEST>…</USER_REQUEST> followed by
//                     injected context (<ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>)
//   PLANNER_RESPONSE  a model turn: model, input/cache_read/output_tokens,
//                     thinking, content (reply text), tool_calls [{name, args}]
//   GENERIC           the outcome of one tool call (status DONE or ERROR)
// Tool calls carry no ids — their GENERIC results follow in call order, so they
// are paired positionally. transcript.jsonl beside it is a cut-down copy (long
// fields truncated, args JSON-encoded) and only serves as a fallback.
// The desktop app's ~/.gemini/antigravity has a brain folder too; search both.
const ANTIGRAVITY_ROOTS = ['antigravity-cli', 'antigravity']
  .map(name => path.join(require('os').homedir(), '.gemini', name));
const ANTIGRAVITY_TRANSCRIPTS = [['transcript_full.jsonl', false], ['transcript.jsonl', true]];

async function findAntigravityTranscriptIn(root, conversationId) {
  const logs = path.join(root, 'brain', conversationId, '.system_generated', 'logs');
  for (const [name, truncated] of ANTIGRAVITY_TRANSCRIPTS) {
    const filePath = path.join(logs, name);
    try {
      const stat = await fs.promises.stat(filePath);
      if (stat.isFile()) return { root, filePath, stat, truncated };
    } catch {}
  }
  return null;
}

async function findAntigravityTranscript(conversationId) {
  if (!conversationId || !UUID_RE.test(conversationId)) return null;
  for (const root of ANTIGRAVITY_ROOTS) {
    const found = await findAntigravityTranscriptIn(root, conversationId);
    if (found) return found;
  }
  return null;
}

// The transcript does not say where the CLI ran or what the conversation is
// called; the CLI's own caches do, partially: cache/conversation_metadata.json
// (title, preview, workspace folders — conversations it loaded lately) and
// cache/last_conversations.json (launch folder -> its latest conversation).
const antigravityJsonCache = new Map(); // filePath -> { mtimeMs, value }

async function readJsonCached(filePath) {
  let stat;
  try { stat = await fs.promises.stat(filePath); } catch { return null; }
  const hit = antigravityJsonCache.get(filePath);
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit.value;
  let value = null;
  try { value = JSON.parse(await fs.promises.readFile(filePath, 'utf8')); } catch {}
  antigravityJsonCache.set(filePath, { mtimeMs: stat.mtimeMs, value });
  return value;
}

function fileUriToPath(uri) {
  if (typeof uri !== 'string') return null;
  if (!uri.startsWith('file://')) return uri || null;
  try { return require('url').fileURLToPath(uri); } catch { return null; }
}

async function loadAntigravityIndex(root) {
  const [meta, last] = await Promise.all([
    readJsonCached(path.join(root, 'cache', 'conversation_metadata.json')),
    readJsonCached(path.join(root, 'cache', 'last_conversations.json')),
  ]);
  const launchFolders = new Map();
  if (last && typeof last === 'object') {
    for (const [folder, id] of Object.entries(last)) {
      if (typeof id === 'string') launchFolders.set(id.toLowerCase(), folder);
    }
  }
  const conversations = (meta && meta.conversations && typeof meta.conversations === 'object') ? meta.conversations : {};
  return {
    info(conversationId) {
      const entry = conversations[conversationId] || conversations[conversationId.toLowerCase()] || {};
      const summary = (entry && entry.summary) || {};
      const workspaces = (Array.isArray(summary.WorkspaceURIs) ? summary.WorkspaceURIs : [])
        .map(fileUriToPath).filter(Boolean);
      const str = v => (typeof v === 'string' && v.trim()) || null;
      return {
        title: str(summary.Title),
        preview: str(summary.Preview),
        cwd: launchFolders.get(conversationId.toLowerCase()) || (workspaces.length === 1 ? workspaces[0] : null),
        workspaces,
      };
    },
  };
}

// Split a USER_INPUT into the prompt itself and the context the CLI appended.
const ANTIGRAVITY_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;

function splitAntigravityInput(content) {
  const text = typeof content === 'string' ? content : '';
  const m = text.match(ANTIGRAVITY_REQUEST_RE);
  if (!m) return { request: text, context: '' };
  return { request: m[1], context: (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim() };
}

// transcript.jsonl stores every arg JSON-encoded ('"/path"', '5000'); decode
// what parses and keep the rest (truncated values no longer parse).
function decodeAntigravityArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v !== 'string') { out[k] = v; continue; }
    try { out[k] = JSON.parse(v); } catch { out[k] = v; }
  }
  return out;
}

// Antigravity args are PascalCase (Path, CommandLine, Content, ...). Add the
// claude-like keys the shared renderer reads for the common tools, keeping the
// original args alongside so nothing is lost in the input view.
function antigravityToolInput(name, args) {
  const a = (args && typeof args === 'object' && !Array.isArray(args)) ? args : { value: args };
  switch (name) {
    case 'run_command':
      return { ...a, command: a.CommandLine, description: a.toolSummary };
    case 'read_file':
      return { ...a, file_path: a.Path };
    case 'write_file':
      return { ...a, file_path: a.Path, content: a.Content };
    case 'edit_file': {
      const input = { ...a, file_path: a.Path };
      if (Array.isArray(a.Edits)) {
        input.edits = a.Edits.map(e => ({ old_string: e && e.Target, new_string: e && e.Replacement }));
      } else {
        input.old_string = a.Target;
        input.new_string = a.Replacement;
      }
      return input;
    }
    default:
      return a;
  }
}

// GENERIC step content opens with "Created At: …\nCompleted At: …" — noise next
// to the tool call, so drop those two lines.
function antigravityStepOutput(content) {
  if (typeof content !== 'string') return content == null ? '' : JSON.stringify(content);
  return content.replace(/^Created At: [^\n]*\n(?:Completed At: [^\n]*\n)?/, '');
}

async function parseAntigravityTranscript(conversationId) {
  const found = await findAntigravityTranscript(conversationId);
  if (!found) return null;
  const { root, filePath, stat, truncated } = found;

  const cacheKey = `antigravity/${conversationId}`;
  if (cache.has(cacheKey) && cacheMtime.has(cacheKey) && cacheMtime.get(cacheKey) >= stat.mtimeMs) {
    return cache.get(cacheKey);
  }

  const info = (await loadAntigravityIndex(root)).info(conversationId);
  const messages = [];
  let model = null;
  let lastUsage = null;
  let lastUsageModel = null;
  let pendingCalls = []; // tool_use ids waiting for their GENERIC result, in call order

  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream });

    rl.on('line', (line) => {
      let obj;
      try { obj = JSON.parse(line); } catch { return; }
      if (!obj || typeof obj !== 'object') return;
      const ts = obj.created_at;
      const step = Number.isInteger(obj.step_index) ? obj.step_index : messages.length;

      if (obj.type === 'USER_INPUT') {
        pendingCalls = [];
        const { request, context } = splitAntigravityInput(obj.content);
        if (request.trim()) messages.push({ type: 'user', role: 'user', timestamp: ts, text: request, toolResults: [], _raw: line });
        if (context) messages.push({ type: 'system', role: 'system', timestamp: ts, text: context, toolResults: [], _raw: line });
        return;
      }

      if (obj.type === 'PLANNER_RESPONSE') {
        // A call left without a result (interrupted run) must not swallow the
        // results of the calls made in this turn.
        pendingCalls = [];
        if (obj.model) model = obj.model;
        const msg = { type: 'assistant', role: 'assistant', timestamp: ts, model: obj.model || model, blocks: [], _raw: line };
        if (typeof obj.thinking === 'string' && obj.thinking.trim()) msg.blocks.push({ type: 'thinking', content: obj.thinking });
        if (typeof obj.content === 'string' && obj.content.trim()) msg.blocks.push({ type: 'text', content: obj.content });
        (Array.isArray(obj.tool_calls) ? obj.tool_calls : []).forEach((call, i) => {
          const name = (call && call.name) || 'tool';
          const args = truncated ? decodeAntigravityArgs(call && call.args) : (call && call.args);
          const id = `antigravity-${step}-${i}`;
          msg.blocks.push({ type: 'tool_use', id, name, input: antigravityToolInput(name, args) });
          pendingCalls.push(id);
        });
        const usage = {
          input_tokens: obj.input_tokens || 0,
          cache_read_input_tokens: obj.cache_read_tokens || 0,
          output_tokens: obj.output_tokens || 0,
        };
        if (usage.input_tokens + usage.cache_read_input_tokens > 0) {
          msg.usage = usage;
          lastUsage = usage;
          lastUsageModel = msg.model;
        }
        messages.push(msg);
        return;
      }

      if (obj.type === 'GENERIC' && pendingCalls.length) {
        const isError = obj.status === 'ERROR' || !!obj.error;
        let content = antigravityStepOutput(obj.content);
        if (!content && isError) content = String(obj.error);
        messages.push({
          type: 'user', role: 'user', timestamp: ts, text: null,
          toolResults: [{ toolUseId: pendingCalls.shift(), content, isError }],
        });
        return;
      }

      // Anything else with text (a GENERIC step no tool call asked for, step
      // types this parser does not know yet) stays visible as folded context.
      if (typeof obj.content === 'string' && obj.content.trim()) {
        messages.push({ type: 'system', role: 'system', timestamp: ts, text: obj.content, toolResults: [], _raw: line });
      }
    });

    rl.on('close', () => {
      const context = lastUsage ? {
        inputTokens: lastUsage.input_tokens,
        cacheCreationTokens: 0,
        cacheReadTokens: lastUsage.cache_read_input_tokens,
        outputTokens: lastUsage.output_tokens,
        total: lastUsage.input_tokens + lastUsage.cache_read_input_tokens,
        model: lastUsageModel,
      } : null;
      const result = {
        sessionId: conversationId,
        slug: `antigravity ${conversationId.slice(0, 8)}`,
        title: info.title,
        cwd: info.cwd || undefined,
        workspaces: info.workspaces,
        model: model || undefined,
        filePath,
        messages,
        subagents: [],
        agentId: null,
        isAntigravity: true,
        context,
      };
      cacheSet(cacheKey, result, stat.mtimeMs);
      resolve(result);
    });

    rl.on('error', () => resolve(null));
  });
}

async function getAntigravityStatus(conversationId) {
  const found = await findAntigravityTranscript(conversationId);
  if (!found) return { isActive: false, mtimeMs: 0 };
  const mtimeMs = found.stat.mtimeMs;
  return { isActive: (Date.now() - mtimeMs) < ACTIVE_THRESHOLD_MS, mtimeMs };
}

// The prompt opens the transcript, so the first line gives the session's
// start time and a preview. It never changes once written — cache by path.
const antigravityHeadCache = new Map(); // filePath -> { timestamp, preview }

async function readAntigravityHead(filePath) {
  if (antigravityHeadCache.has(filePath)) return antigravityHeadCache.get(filePath);
  let head = { timestamp: null, preview: null };
  try {
    const obj = JSON.parse(await readFirstLine(filePath));
    const preview = obj.type === 'USER_INPUT' ? splitAntigravityInput(obj.content).request.replace(/\s+/g, ' ').trim() : '';
    head = { timestamp: obj.created_at || null, preview: preview.slice(0, 200) || null };
  } catch {}
  if (head.timestamp) antigravityHeadCache.set(filePath, head);
  return head;
}

async function listAntigravitySessions() {
  const sessions = [];
  const seen = new Set();
  for (const root of ANTIGRAVITY_ROOTS) {
    let entries;
    try { entries = await fs.promises.readdir(path.join(root, 'brain'), { withFileTypes: true }); }
    catch { continue; }
    const index = await loadAntigravityIndex(root);
    for (const entry of entries) {
      const id = entry.name;
      if (!entry.isDirectory() || !UUID_RE.test(id) || seen.has(id.toLowerCase())) continue;
      // Conversations that never got past the prompt box have no transcript.
      const found = await findAntigravityTranscriptIn(root, id);
      if (!found) continue;
      seen.add(id.toLowerCase());
      const info = index.info(id);
      const head = await readAntigravityHead(found.filePath);
      sessions.push({
        sessionId: id,
        title: info.title,
        preview: info.preview || head.preview,
        cwd: info.cwd,
        workspaces: info.workspaces,
        timestamp: head.timestamp || found.stat.mtime.toISOString(),
        lastModified: found.stat.mtime.toISOString(),
        fileSize: found.stat.size,
        isActive: (Date.now() - found.stat.mtimeMs) < ACTIVE_THRESHOLD_MS,
      });
    }
  }
  sessions.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return sessions;
}

// ── Where transcripts are looked up ────────────────────────────────────

// /Users/me/.codex -> ~/.codex
function tildePath(filePath) {
  const userHome = require('os').homedir();
  return filePath.startsWith(userHome + path.sep) ? `~${filePath.slice(userHome.length)}` : filePath;
}

// The folders searched for a session of each agent, for the page to name when
// there is no file.
const searchedFolders = {
  claude: async projectDir => [tildePath(path.join(PROJECTS_DIR, projectDir))],
  codex: async () => (await codexHomes()).map(home => tildePath(path.join(home, 'sessions'))),
  antigravity: async () => ANTIGRAVITY_ROOTS.map(root => tildePath(path.join(root, 'brain'))),
};

module.exports = {
  searchedFolders,
  listProjects, listSessions, parseTranscript, isSessionActive, getSessionStatus,
  parseCodexRollout, getCodexStatus,
  listAntigravitySessions, parseAntigravityTranscript, getAntigravityStatus,
  // Shared with langfuse.js, which builds the same message shape from traces.
  UUID_RE, SKILL_BODY_RE, normalizeImage, tagSkillLoads,
  codexToolInput, codexToolOutput, antigravityToolInput, antigravityStepOutput,
};

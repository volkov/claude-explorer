// Agent sessions that live only in Langfuse, turned into the shape the
// transcript views already render (see parser.js). Read only.
//
// Off unless ~/.config/claude-explorer/langfuse.json exists (format: README).
// The project's key can read everybody's traces, so a session is shown only
// when every one of its traces belongs to the configured user. The secret key
// comes from a command, stays in this process's memory and never appears in an
// error message, a log line or a response.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { createHash } = require('crypto');
const {
  UUID_RE, SKILL_BODY_RE, normalizeImage, tagSkillLoads,
  codexToolInput, codexToolOutput, antigravityToolInput, antigravityStepOutput,
} = require('./parser');

const CONFIG_PATH = path.join(os.homedir(), '.config', 'claude-explorer', 'langfuse.json');
const KEY_COMMAND_TIMEOUT_MS = 60000; // a vault CLI takes several seconds, more when it renews a login
const REQUEST_TIMEOUT_MS = 30000; // the first request after a while has taken 15 s
const TRACE_CONCURRENCY = 4;
const SESSION_CACHE_MAX = 10;

// `code` is for the page's logic, `title` and `message` are what it shows.
class LangfuseError extends Error {
  constructor(code, status, title, message) {
    super(message);
    this.code = code;
    this.status = status;
    this.title = title;
  }
}

// ── Settings ───────────────────────────────────────────────────────────

function parseConfig(text) {
  const invalid = why => new LangfuseError('config', 500, 'Langfuse settings are not valid', `~/.config/claude-explorer/langfuse.json: ${why}. The README describes the format.`);
  let raw;
  try { raw = JSON.parse(text); } catch { throw invalid('not valid JSON'); }
  if (!raw || typeof raw !== 'object') throw invalid('not a JSON object');
  for (const field of ['baseUrl', 'projectId', 'publicKey', 'userId']) {
    if (typeof raw[field] !== 'string' || !raw[field].trim()) throw invalid(`"${field}" is missing`);
  }
  if (!/^https?:\/\/[^/]/i.test(raw.baseUrl)) throw invalid('"baseUrl" must start with https:// or http://');
  const command = raw.secretKeyCommand;
  if (!Array.isArray(command) || !command.length || !command.every(part => typeof part === 'string') || !command[0]) {
    throw invalid('"secretKeyCommand" must be a list: the program and its arguments');
  }
  return { ...raw, baseUrl: raw.baseUrl.replace(/\/+$/, '') };
}

function readConfigText() {
  try {
    return fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new LangfuseError('config', 500, 'Langfuse settings are not readable', `Reading ~/.config/claude-explorer/langfuse.json failed (${e.code}).`);
  }
}

// ── Langfuse API ───────────────────────────────────────────────────────

// Only the program name and the outcome are reported: the arguments name the
// vault, and stderr or stdout could carry the key itself.
function runKeyCommand([program, ...args]) {
  const failed = what => new LangfuseError('key', 502, 'Could not get the Langfuse key',
    `The key command (${path.basename(program)}) ${what}. Its login may have expired: run secretKeyCommand from ~/.config/claude-explorer/langfuse.json in a terminal to see the reason.`);
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { encoding: 'utf8' }, (err, stdout) => {
      clearTimeout(timer);
      if (err && err.code === 'ENOENT') return reject(failed('was not found on the PATH of the server'));
      if (err) return reject(failed(Number.isInteger(err.code) ? `failed with exit code ${err.code}` : 'could not run'));
      const key = stdout.trim();
      return key ? resolve(key) : reject(failed('printed nothing'));
    });
    // Not execFile's own timeout: that one waits for the output to close, and a
    // wrapper script leaves a child behind that keeps it open.
    const timer = setTimeout(() => {
      reject(failed(`did not finish in ${KEY_COMMAND_TIMEOUT_MS / 1000} s`));
      child.kill();
    }, KEY_COMMAND_TIMEOUT_MS);
    // Without a terminal nobody can answer a prompt; let the command fail instead.
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(); }
  });
}

function createClient(config) {
  let keyPromise = null;
  const accepted = new WeakSet(); // lookups whose key Langfuse has accepted

  function secretKey() {
    if (!keyPromise) {
      const lookup = runKeyCommand(config.secretKeyCommand);
      keyPromise = lookup;
      lookup.catch(() => { if (keyPromise === lookup) keyPromise = null; });
    }
    return keyPromise;
  }

  async function get(apiPath, isRetry) {
    const lookup = secretKey();
    const key = await lookup;
    const unreachable = message => new LangfuseError('unreachable', 502, 'Langfuse is unreachable', message);
    let status, body;
    try {
      const res = await fetch(config.baseUrl + apiPath, {
        headers: { Authorization: `Basic ${Buffer.from(`${config.publicKey}:${key}`).toString('base64')}` },
        redirect: 'manual', // a redirect means a login page, never the API
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = res.status;
      body = await res.text();
    } catch (e) {
      if (e.name === 'TimeoutError') throw unreachable(`No answer within ${REQUEST_TIMEOUT_MS / 1000} s. Check the network or the VPN.`);
      const reason = e.cause && e.cause.code ? ` (${e.cause.code})` : '';
      throw unreachable(`The connection failed${reason}. Check the network or the VPN.`);
    }
    if (status === 401 || status === 403) {
      if (keyPromise === lookup) keyPromise = null;
      // This key worked before, so it was replaced: look it up again, once.
      if (accepted.has(lookup) && !isRetry) return get(apiPath, true);
      throw new LangfuseError('rejected', 502, 'Langfuse rejected the key', `Langfuse answered ${status}. Check publicKey, projectId and secretKeyCommand in ~/.config/claude-explorer/langfuse.json.`);
    }
    if (status !== 200) throw unreachable(`It answered with status ${status}.`);
    accepted.add(lookup);
    try { return JSON.parse(body); } catch { throw unreachable('Its answer is not JSON.'); }
  }

  // Fails closed: a trace without the expected session and user is not shown.
  function checkOwner(trace, sessionId) {
    if (trace && trace.sessionId === sessionId && trace.userId === config.userId) return;
    throw new LangfuseError('foreign', 403, 'This session is not shown', 'Some of its traces belong to another Langfuse user, and only sessions of the configured userId are shown.');
  }

  // All traces of the session, without their contents.
  async function listTraces(sessionId) {
    const traces = new Map();
    for (let page = 1, pages = 1; page <= pages; page++) {
      const query = new URLSearchParams({ sessionId, page, limit: 100, fields: 'core,observations' });
      const answer = await get(`/api/public/traces?${query}`);
      if (!answer || !Array.isArray(answer.data)) throw new LangfuseError('unreachable', 502, 'Langfuse is unreachable', 'Its answer has no list of traces.');
      for (const trace of answer.data) {
        checkOwner(trace, sessionId);
        traces.set(trace.id, trace);
      }
      pages = (answer.meta && answer.meta.totalPages) || 1;
    }
    return [...traces.values()];
  }

  async function getTrace(id, sessionId) {
    const trace = await get(`/api/public/traces/${encodeURIComponent(id)}`);
    checkOwner(trace, sessionId);
    return trace;
  }

  return { listTraces, getTrace };
}

// ── Trace → messages ───────────────────────────────────────────────────

const AGENTS = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

// Fields come decoded or as JSON strings, depending on how they were stored.
function decode(value) {
  if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value;
  try { return JSON.parse(value); } catch { return value; }
}

function asObject(value) {
  const decoded = decode(value);
  return decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? decoded : {};
}

function asText(value) {
  if (value == null) return '';
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}

// The text of a {role, content} field.
function contentOf(value) {
  const decoded = decode(value);
  if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) return asText(decoded.content);
  return asText(value);
}

// Claude results made of content blocks were sent as the JSON of those blocks.
const RESULT_BLOCKS = ['text', 'image', 'tool_reference'];
const LOST_IMAGE = '[image: not kept in Langfuse]';

function claudeToolOutput(value) {
  const decoded = decode(value);
  if (Array.isArray(decoded) && decoded.length && decoded.every(b => b && RESULT_BLOCKS.includes(b.type))) {
    const parts = [];
    const images = [];
    for (const block of decoded) {
      const image = block.type === 'image' ? normalizeImage(block) : null;
      if (image) images.push(image);
      else parts.push(block.type === 'image' ? LOST_IMAGE : (block.text || block.tool_name || ''));
    }
    const result = { content: parts.join('\n'), isError: false };
    if (images.length) result.images = images;
    return result;
  }
  // A field is cut at 20,000 characters, which leaves an image as broken base64.
  const content = /^\s*\[\s*\{\s*"type":\s*"image"/.test(value) ? LOST_IMAGE : asText(value);
  // The error flag is not sent, but Claude Code starts failed results this way.
  return { content, isError: /^(<tool_use_error>|Exit code [1-9]\d*(\n|$))/.test(content) };
}

function toolOutput(agent, value) {
  if (agent === 'codex') {
    return codexToolOutput({ type: 'custom_tool_call_output', output: typeof value === 'string' ? value : JSON.stringify(value) });
  }
  if (agent === 'antigravity') return { content: antigravityStepOutput(value), isError: false };
  return claudeToolOutput(value);
}

function toolInput(agent, name, input) {
  if (agent === 'codex') {
    return typeof input === 'string'
      ? codexToolInput({ type: 'custom_tool_call', name, input })
      : codexToolInput({ type: 'function_call', name, arguments: JSON.stringify(input) });
  }
  if (agent === 'antigravity') return antigravityToolInput(name, input);
  return input && typeof input === 'object' && !Array.isArray(input) ? input : { value: input };
}

// Token counts in the form each agent's own transcripts have here: codex counts
// cached input inside the input (the trace has them apart), Claude next to it.
function applyUsage(msg, agent, usage) {
  if (!usage) return;
  const input = usage.input || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheCreation = usage.cache_creation_input_tokens || 0;
  const output = usage.output || 0;
  if (input + cacheRead + cacheCreation === 0) return;
  if (agent === 'codex') {
    msg.context = { total: input + cacheRead + output, window: null, inputTokens: input + cacheRead, cachedInputTokens: cacheRead, outputTokens: output };
  } else {
    msg.usage = { input_tokens: input, cache_creation_input_tokens: cacheCreation, cache_read_input_tokens: cacheRead, output_tokens: output };
  }
}

// What the { } JSON button shows: the record without SDK noise and without
// parts that are on the page anyway (observations, a generation's input).
function rawJson(record, omit) {
  const { resourceAttributes, scope, ...metadata } = asObject(record.metadata);
  const raw = { ...record, metadata };
  for (const key of omit) delete raw[key];
  return JSON.stringify(raw);
}

const RAW_OMIT_TRACE = ['observations', 'scores', 'output'];
const RAW_OMIT_GENERATION = [
  'input', 'costDetails', 'usage', 'usagePricingTierId', 'usagePricingTierName', 'inputPrice', 'outputPrice', 'totalPrice',
  'calculatedInputCost', 'calculatedOutputCost', 'calculatedTotalCost', 'unit', 'promptTokens', 'completionTokens', 'totalTokens',
];

function inOrder(a, b) {
  const [i, j] = [a, b].map(o => asObject(o.metadata).assistant_index);
  if (Number.isInteger(i) && Number.isInteger(j) && i !== j) return i - j;
  return String(a.startTime).localeCompare(String(b.startTime));
}

function traceAgent(trace) {
  const tags = Array.isArray(trace.tags) ? trace.tags : [];
  return Object.keys(AGENTS).find(agent => tags.includes(agent)) || 'claude-code';
}

const ofType = (trace, type) => (Array.isArray(trace.observations) ? trace.observations : []).filter(o => o && o.type === type);

// Claude and codex call ids are unique; Antigravity ones only within a turn.
const callKey = (trace, id) => (traceAgent(trace) === 'antigravity' ? `${trace.id}/${id}` : id);

// Every tool call of the session: call id -> { name, input, output, start,
// generationId }. A call can be recorded twice (see collectReplies), the second
// time with the time of sending instead of its own, so the earliest time is right.
function collectTools(turns) {
  const tools = new Map();
  for (const trace of turns) {
    for (const o of ofType(trace, 'TOOL')) {
      const metadata = asObject(o.metadata);
      const id = callKey(trace, metadata.tool_id || o.id);
      const known = tools.get(id) || {
        name: metadata.tool_name || String(o.name || 'tool').replace(/^Tool: /, ''),
        input: decode(o.input),
        generationId: o.parentObservationId,
      };
      tools.set(id, {
        ...known,
        output: known.output == null ? o.output : known.output,
        start: known.start && known.start < o.startTime ? known.start : o.startTime,
      });
    }
  }
  return tools;
}

// The model messages of each turn. A message with several parts can be sent
// twice: first its last part with the usage, then all parts without it, and the
// second record even falls into the next turn when the message loaded a skill.
// The shared tool call ids give such a copy away; it only fills in what the
// message still lacks.
function collectReplies(turns, tools) {
  const replyByCall = new Map();
  const toolsByGeneration = new Map();
  for (const [id, tool] of tools) {
    toolsByGeneration.set(tool.generationId, [...(toolsByGeneration.get(tool.generationId) || []), id]);
  }
  return turns.map(trace => {
    const replies = [];
    for (const generation of ofType(trace, 'GENERATION').sort(inOrder)) {
      const output = asObject(generation.output);
      const calls = (Array.isArray(output.tool_calls) ? output.tool_calls : []).filter(Boolean).map((call, i) => ({
        id: callKey(trace, call.id || `${generation.id}-${i}`), name: call.name || 'tool', input: call.input,
      }));
      for (const id of toolsByGeneration.get(generation.id) || []) {
        if (!calls.some(call => call.id === id)) calls.push({ id, name: tools.get(id).name, input: tools.get(id).input });
      }
      const text = contentOf(generation.output);
      const usage = generation.usageDetails && Object.keys(generation.usageDetails).length ? generation.usageDetails : null;

      const owners = [...new Set(calls.map(call => replyByCall.get(call.id)).filter(Boolean))];
      if (!owners.length) {
        const reply = {
          generations: [generation], text, calls, usage,
          unattributed: Array.isArray(output.unattributed_results) ? output.unattributed_results : [],
        };
        for (const call of calls) replyByCall.set(call.id, reply);
        replies.push(reply);
        continue;
      }
      const first = owners[0];
      const last = owners[owners.length - 1];
      first.text = first.text || text;
      last.usage = last.usage || usage;
      last.generations.push(generation);
      const inLast = calls.filter(call => (replyByCall.get(call.id) || last) === last);
      last.calls = [...inLast, ...last.calls.filter(call => !inLast.some(other => other.id === call.id))];
      for (const call of inLast) replyByCall.set(call.id, last);
    }
    return replies;
  });
}

// One trace is one turn: the prompt, then every model message with its results.
function turnMessages(trace, replies, tools) {
  const agent = traceAgent(trace);
  const messages = [];
  const prompt = contentOf(trace.input);
  if (prompt.trim()) {
    const msg = { type: 'user', role: 'user', timestamp: trace.timestamp, text: prompt, toolResults: [], _raw: rawJson(trace, RAW_OMIT_TRACE) };
    // Loading a skill opens a turn whose "prompt" is the skill body.
    if (agent === 'claude-code' && SKILL_BODY_RE.test(prompt)) msg.isMeta = true;
    messages.push(msg);
  }

  for (const reply of replies) {
    const [generation] = reply.generations;
    // A generation spans the model's thinking and its tools. The message was
    // written when the tools started, or at the end when there were none.
    const started = reply.calls.map(call => tools.get(call.id) && tools.get(call.id).start).filter(Boolean).sort()[0];
    const msg = {
      type: 'assistant', role: 'assistant',
      timestamp: started || generation.endTime || generation.startTime,
      model: generation.model || undefined,
      blocks: [],
      _raw: reply.generations.length === 1
        ? rawJson(generation, RAW_OMIT_GENERATION)
        : `[${reply.generations.map(g => rawJson(g, RAW_OMIT_GENERATION)).join(',')}]`,
    };
    if (reply.text.trim()) msg.blocks.push({ type: 'text', content: reply.text });
    for (const call of reply.calls) {
      msg.blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: toolInput(agent, call.name, call.input) });
    }
    applyUsage(msg, agent, reply.usage);
    messages.push(msg);

    // Results of parallel Antigravity calls have no ids; like in its local
    // transcripts they follow in call order.
    const unattributed = [...reply.unattributed];
    const toolResults = [];
    for (const call of reply.calls) {
      const tool = tools.get(call.id) || {};
      const output = tool.output == null ? unattributed.shift() : tool.output;
      if (output == null) continue;
      toolResults.push({ toolUseId: call.id, ...toolOutput(agent, output) });
    }
    if (toolResults.length) messages.push({ type: 'user', role: 'user', timestamp: msg.timestamp, text: null, toolResults });
  }

  // The turn's record can arrive before its generations; it has the last reply.
  if (!ofType(trace, 'GENERATION').length) {
    const text = contentOf(trace.output);
    if (text.trim()) messages.push({ type: 'assistant', role: 'assistant', timestamp: trace.timestamp, blocks: [{ type: 'text', content: text }] });
  }
  return messages;
}

function turnNumber(trace) {
  return Number(asObject(trace.metadata).turn_number) || 0;
}

// Conversation order is the time of the prompts; turn numbers follow the order
// of sending. A turn whose answer was revised is sent again as a whole, so of
// several traces of the same prompt only the most complete one counts.
function orderTurns(traces) {
  const size = trace => ofType(trace, 'GENERATION').length;
  const turns = new Map();
  for (const trace of [...traces].sort((a, b) => turnNumber(a) - turnNumber(b))) {
    const key = JSON.stringify([trace.timestamp, contentOf(trace.input)]);
    const known = turns.get(key);
    if (!known || size(trace) >= size(known)) turns.set(key, trace);
  }
  return [...turns.values()].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)) || turnNumber(a) - turnNumber(b));
}

function buildSession(sessionId, traces) {
  const turns = orderTurns(traces);
  const latest = turns[turns.length - 1];
  const agent = traceAgent(latest);
  const metadata = asObject(latest.metadata);
  const tools = collectTools(turns);
  const replies = collectReplies(turns, tools);
  const messages = turns.flatMap((trace, i) => turnMessages(trace, replies[i], tools));

  const toolUseBlocks = new Map();
  for (const msg of messages) {
    for (const block of msg.blocks || []) if (block.type === 'tool_use') toolUseBlocks.set(block.id, block);
  }
  tagSkillLoads(messages, toolUseBlocks);

  // The header shows the context of the latest message that has one.
  const last = messages.filter(m => m.usage || m.context).pop();
  let context = null;
  if (last && last.context) {
    context = { ...last.context, model: last.model || null };
  } else if (last) {
    const u = last.usage;
    context = {
      inputTokens: u.input_tokens,
      cacheCreationTokens: u.cache_creation_input_tokens,
      cacheReadTokens: u.cache_read_input_tokens,
      outputTokens: u.output_tokens,
      total: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens,
      model: last.model || null,
    };
  }
  const models = messages.map(m => m.model).filter(Boolean);
  return {
    sessionId,
    slug: sessionId.slice(0, 8),
    version: metadata.cli_version || undefined,
    gitBranch: metadata.git_branch || undefined,
    model: models[models.length - 1],
    messages,
    subagents: [],
    agentId: null,
    isCodex: agent === 'codex',
    isAntigravity: agent === 'antigravity',
    context,
    langfuse: { agent: AGENTS[agent], turns: turns.length },
  };
}

// ── Sessions ───────────────────────────────────────────────────────────

let active = null; // { text, config, client, sessions } for the current settings file

function connect() {
  const text = readConfigText();
  if (text === null) {
    active = null;
    throw new LangfuseError('off', 404, 'Langfuse is not set up', 'This link needs ~/.config/claude-explorer/langfuse.json. The README describes the format.');
  }
  if (!active || active.text !== text) {
    const config = parseConfig(text);
    active = { text, config, client: createClient(config), sessions: new Map() };
  }
  return active;
}

function checkSessionId(sessionId) {
  if (UUID_RE.test(sessionId)) return sessionId.toLowerCase();
  throw new LangfuseError('invalid_id', 400, 'Not a session ID', 'A session ID looks like 01234567-89ab-cdef-0123-456789abcdef.');
}

// Changes when a turn arrives or an arrived one gets more observations.
const traceStamp = trace => `${trace.id}:${trace.updatedAt}:${(trace.observations || []).length}`;
function revisionOf(traces) {
  if (!traces.length) return null;
  return createHash('sha256').update(traces.map(traceStamp).sort().join('|')).digest('hex').slice(0, 16);
}

// Is the feature on, and could this be a Langfuse session? Decides whether a
// link without a local file is worth looking up.
function canOpen(sessionId) {
  return UUID_RE.test(sessionId) && fs.existsSync(CONFIG_PATH);
}

async function getStatus(sessionId) {
  const id = checkSessionId(sessionId);
  return { revision: revisionOf(await connect().client.listTraces(id)) };
}

async function getTranscript(sessionId) {
  const id = checkSessionId(sessionId);
  const { config, client, sessions } = connect();
  const list = await client.listTraces(id);
  if (!list.length) {
    throw new LangfuseError('no_trace', 404, 'No trace in Langfuse yet', 'A turn gets there only after it ends, so a running agent has none until its first turn is over. A session that finished long ago did not send its traces.');
  }

  // Finished turns do not change: fetch only what the last visit did not have.
  const known = sessions.get(id) || new Map();
  sessions.delete(id);
  sessions.set(id, known);
  if (sessions.size > SESSION_CACHE_MAX) sessions.delete(sessions.keys().next().value);
  const missing = list.filter(trace => !known.has(traceStamp(trace)));
  const traces = new Map(list.map(trace => [trace.id, known.get(traceStamp(trace))]));
  await Promise.all(Array.from({ length: TRACE_CONCURRENCY }, async () => {
    for (let next = missing.shift(); next; next = missing.shift()) {
      const trace = await client.getTrace(next.id, id);
      traces.set(next.id, trace);
      // Not yet complete compared to the list: ask again next time.
      if ((trace.observations || []).length >= (next.observations || []).length) known.set(traceStamp(next), trace);
    }
  }));
  const current = new Set(list.map(traceStamp));
  for (const stamp of known.keys()) if (!current.has(stamp)) known.delete(stamp);

  const session = buildSession(id, [...traces.values()]);
  session.langfuse.revision = revisionOf(list);
  session.langfuse.url = `${config.baseUrl}/project/${encodeURIComponent(config.projectId)}/sessions/${id}`;
  return session;
}

module.exports = { LangfuseError, canOpen, getStatus, getTranscript };

// Background compaction for Qwen Code on the local Strata engine.
// Qwen Code compacts a session by asking the model for a summary, and the user waits for that answer. This module runs in
// Qwen's engine process (qwen serve). The agent processes send their model requests through it (strata-compact-agent.mjs),
// so it sees every request to Strata, prepares the same summary while the model is free, and answers Qwen's own
// compaction request with it at once. After a long absence it starts that compaction itself (see compactIdle()).
// Anything this module cannot match is passed to Strata unchanged, so Qwen then compacts the usual way.
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, 'compact');
const LOG = join(DATA, 'compact.log');
const TEMPLATE = join(DATA, 'template.json');
const RULES = join(DATA, 'instructions.txt');

const DEFAULTS = {
  enabled: true,
  // Shares of Qwen's own auto-compaction threshold (by default 85% of the context window)
  prepareAt: 0.7,
  prepareAtOnce: 0.8,
  prepareAfterIdleSeconds: 120,
  reprepareGrowth: 0.04,
  // From prepareAtOnce a summary is written beside the running turn, in another slot of the engine; it is written again
  // when the history has grown by this share since the last one
  reprepareGrowthInTurn: 0.1,
  idleCompactAt: 0.7,
  idleCompactAfterSeconds: 600,
  quietSeconds: 3,
  // Messages that came after the prepared summary are appended to it as text within these limits
  maxLaterChars: 100000,
  maxToolResultChars: 2000,
  // Writes one line per request to compact.log
  debug: false,
};

// Qwen Code's own values (chatCompressionService.ts)
const COMPACT_MAX_OUTPUT_TOKENS = 20000;
const AUTOCOMPACT_BUFFER = 13000;
const DEFAULT_PCT = 0.85;
const DEFAULT_SUFFIX = 'Do not call tools; tool execution is disabled for this request. '
  + 'First, reason in your <analysis> block. Then, produce the <state_snapshot> XML.';
// Stands in Qwen's compaction requests for an assistant message that held only reasoning
const THOUGHT = /^\s*\[thought omitted\]\s*$/;
const HINT = /<compaction-transcript-hint>[\s\S]*?(?:<\/compaction-transcript-hint>|$)/g;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

const settings = { ...DEFAULTS, ...readJson(join(DATA, 'settings.json')) };
let template = readJson(TEMPLATE);

function log(message) {
  try {
    if (statSync(LOG, { throwIfNoEntry: false })?.size > 512 * 1024) renameSync(LOG, `${LOG}.old`);
    appendFileSync(LOG, `${new Date().toISOString()} ${message}\n`);
  } catch {}
}

const hash = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part?.type === 'text' ? part.text : part?.type ? `[${part.type}]` : '')).join('\n');
}

// A message's identity for matching histories. Tool results count by their call id only, because Qwen may shorten old
// results in place; the hint that Qwen adds after a compaction and drops from the next compaction request is ignored.
function keyOf(message) {
  if (!message || message.role === 'system' || message.role === 'developer') return null;
  if (message.role === 'tool') return `t:${message.tool_call_id}`;
  const text = textOf(message.content).replace(HINT, '').replace(THOUGHT, '').replace(/\s+/g, ' ').trim();
  const calls = (message.tool_calls ?? []).map((call) => call.id).join(',');
  return text || calls ? `${message.role[0]}:${hash(text)}:${calls}` : null;
}

const listed = (messages) => messages.filter(keyOf);
const keysOf = (messages) => listed(messages).map(keyOf);
const startsWith = (keys, prefix) => prefix.length <= keys.length && prefix.every((key, index) => keys[index] === key);

// Qwen edits some messages for a compaction request: it relabels an earlier summary, drops its last line and puts
// placeholders in place of images. Such a message still holds nearly all lines of the original.
function sameMessage(mine, theirs) {
  if (keyOf(mine) === keyOf(theirs)) return true;
  if (mine.role !== theirs.role || mine.role === 'tool') return false;
  const ids = (message) => (message.tool_calls ?? []).map((call) => call.id).join(',');
  if (ids(mine) !== ids(theirs)) return false;
  const lines = (message) => textOf(message.content).replace(HINT, '').split('\n').map((line) => line.trim()).filter(Boolean);
  const found = new Set(lines(theirs));
  let total = 0;
  let kept = 0;
  for (const line of lines(mine)) {
    total += line.length;
    if (found.has(line)) kept += line.length;
  }
  return total > 0 && kept / total >= 0.9;
}

// Whether one history is the beginning of the other
const sameHistory = (mine, theirs) => mine.length > 0 && theirs.length > 0
  && mine.slice(0, theirs.length).every((message, index) => sameMessage(message, theirs[index]));

// Qwen's auto-compaction threshold in tokens, by the same formula as computeThresholds in Qwen Code
function thresholdOf(model) {
  const qwen = readJson(join(homedir(), '.qwen', 'settings.json')) ?? {};
  const entry = Object.values(qwen.modelProviders ?? {}).flat().find((provider) => provider?.id === model);
  const window = Number(process.env.STRATA_COMPACT_WINDOW) || entry?.generationConfig?.contextWindowSize || 262144;
  const configured = qwen.context?.autoCompactThreshold;
  const pct = typeof configured === 'number' && configured > 0 && configured <= 1 ? configured : DEFAULT_PCT;
  const ceiling = window - COMPACT_MAX_OUTPUT_TOKENS - AUTOCOMPACT_BUFFER;
  return ceiling > 0 ? Math.min(pct * window, ceiling) : pct * window;
}

// Qwen's compaction prompt, read from its installed files until a real compaction request shows the exact text
let extracted;
function extractedPrompt() {
  if (extracted !== undefined) return extracted;
  extracted = null;
  const head = 'function getCompressionPrompt(){return`';
  try {
    const dir = join(dirname(process.execPath), '..', 'lib', 'chunks');
    for (const name of readdirSync(dir)) {
      const source = readFileSync(join(dir, name), 'utf8');
      const start = source.indexOf(head);
      if (start < 0) continue;
      // The template ends at the first backtick that is not escaped
      let end = start + head.length;
      while (end < source.length && source[end] !== '`') end += source[end] === '\\' ? 2 : 1;
      const body = source.slice(start + head.length, end);
      // A template with substitutions cannot be read without Qwen's own code
      if (!body.includes('${') && body.includes('<state_snapshot>')) extracted = new Function(`return \`${body}\`;`)();
      break;
    }
  } catch (error) {
    log(`the compaction prompt could not be read from Qwen's files: ${error.message}`);
  }
  return extracted;
}

function rules() {
  try {
    return readFileSync(RULES, 'utf8').trim().slice(0, 4000);
  } catch {
    return '';
  }
}

function compactionText() {
  const base = template?.base ?? extractedPrompt();
  if (!base) return null;
  const extra = rules();
  return `${base}${extra ? `\n\nAdditional Instructions:\n${extra}` : ''}\n\n${template?.suffix ?? DEFAULT_SUFFIX}`;
}

// Keeps the exact text of Qwen's compaction request, so the summaries prepared later ask for the same thing
function remember(text) {
  const at = text.indexOf('Do not call tools;');
  if (at < 0) return;
  const head = text.slice(0, at).trimEnd();
  const extra = head.indexOf('\n\nAdditional Instructions:\n');
  const base = extra >= 0 ? head.slice(0, extra) : head;
  if (!base.includes('</state_snapshot>')) return;
  const suffix = text.slice(at);
  if (base === template?.base && suffix === template?.suffix) return;
  template = { base, suffix, saved: new Date().toISOString() };
  try {
    writeFileSync(TEMPLATE, JSON.stringify(template, null, 2));
  } catch {}
}

function headersOf(init) {
  const headers = {};
  new Headers(init?.headers).forEach((value, name) => {
    if (name !== 'content-length') headers[name] = value;
  });
  return headers;
}

// Returns the request when it is a chat completion sent to a local engine, otherwise null
function inspect(input, init) {
  try {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'POST' || !url.pathname.endsWith('/chat/completions') || !LOOPBACK.has(url.hostname)) return null;
    if (typeof init.body !== 'string') return null;
    const body = JSON.parse(init.body);
    if (!Array.isArray(body.messages) || !body.messages.length) return null;
    const headers = headersOf(init);
    const last = textOf(body.messages.at(-1).content);
    // Qwen asks in two forms: inside the conversation, or with the summary prompt as the system prompt
    const dedicated = textOf(body.messages[0].content).includes('<state_snapshot>') && !last.includes('Do not call tools;');
    const compaction = body.messages.at(-1).role === 'user' && last.length < 40000
      && /<state_snapshot> XML\.\s*$/.test(last) && (dedicated || last.includes('Do not call tools;'));
    return { url: url.href, body, headers, compaction, dedicated, last };
  } catch {
    return null;
  }
}

async function readReply(stream, streaming) {
  const reply = { content: '', reasoning: '', calls: [], finish: null, usage: null };
  const take = (data) => {
    if (data.usage) reply.usage = data.usage;
    const choice = data.choices?.[0];
    if (!choice) return;
    const part = (streaming ? choice.delta : choice.message) ?? {};
    reply.content += part.content ?? '';
    reply.reasoning += part.reasoning_content ?? '';
    for (const call of part.tool_calls ?? []) {
      const slot = (reply.calls[call.index ?? reply.calls.length] ??= { id: '', name: '', arguments: '' });
      slot.id ||= call.id ?? '';
      slot.name += call.function?.name ?? '';
      slot.arguments += call.function?.arguments ?? '';
    }
    reply.finish = choice.finish_reason ?? reply.finish;
  };
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (!streaming) continue;
    let end;
    while ((end = text.indexOf('\n')) >= 0) {
      const line = text.slice(0, end).trim();
      text = text.slice(end + 1);
      if (line.startsWith('data:') && !line.endsWith('[DONE]')) take(JSON.parse(line.slice(5)));
    }
  }
  if (!streaming) take(JSON.parse(text));
  reply.calls = reply.calls.filter(Boolean);
  return reply;
}

const replyMessage = (reply) => ({
  role: 'assistant',
  content: reply.content,
  ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}),
});

function snapshotOf(content) {
  // Qwen removes the analysis block itself and everything after an unclosed one, so only the snapshot is kept
  const body = content.replace(/<analysis>[\s\S]*?<\/analysis>/, '');
  const start = body.indexOf('<state_snapshot>');
  const end = body.lastIndexOf('</state_snapshot>');
  if (start < 0 || end < start || !body.slice(start + '<state_snapshot>'.length, end).trim()) return null;
  return body.slice(start, end + '</state_snapshot>'.length).replace(/<(\/?)analysis>/g, '&lt;$1analysis&gt;');
}

// Conversations of Qwen's agents, by their system prompt and first message
const conversations = new Map();
let busy = 0;
let lastActivity = Date.now();
let preparing = null;
let nextCheck = 0;
let armed = null;
// Summaries that replaced a session's history, by their opening text: the conversation that goes on after a compaction
// inside a turn starts with the summary and no longer contains the user's prompt
const compacted = new Map();
const flat = (text) => text.replace(/\s+/g, ' ').trim();
const openingOf = (summary) => flat(summary.replace('<state_snapshot>', '').replace('</state_snapshot>', '')).slice(0, 300);
function noteCompacted(summary, session) {
  const opening = summary && session ? openingOf(summary) : '';
  if (opening.length < 40) return;
  compacted.set(opening, { session, until: Date.now() + 3600000 });
  for (const [key, value] of compacted) if (compacted.size > 10 || value.until < Date.now()) compacted.delete(key);
}
function adoptedSession(call) {
  const early = call.body.messages.slice(0, 4).filter((message) => message.role === 'user').map((message) => flat(textOf(message.content)));
  for (const [opening, value] of compacted) {
    if (value.until > Date.now() && early.some((text) => text.includes(opening))) {
      compacted.delete(opening);
      return value.session;
    }
  }
  return null;
}

// The texts that the user sent to each Qwen session recently; they show which session a conversation belongs to
const prompts = [];
// How to reach Qwen's own session API, taken from the requests of its page
let auth = {};
let port = 0;
// The last time when the user sent something or opened a session
let lastSeen = Date.now();

const plain = (text) => text.split(/\r?\n/).map((line) => line.trim()).join('\n').trim();

// The session whose prompt stands in the last user message as whole lines; Qwen may add reminders and files around it
function sessionOf(call) {
  const last = call.body.messages.findLast((message) => message.role === 'user');
  const text = `\n${plain(textOf(last?.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '\n'))}\n`;
  return prompts.find((prompt) => text.includes(`\n${prompt.text}\n`))?.session ?? null;
}

// The history after the last finished turn
const historyOf = ({ history }) => history ?? [];

// After a rewind the prepared summaries describe messages that no longer exist
function forget(session) {
  if (preparing?.conversation.session === session) stopPreparing();
  for (const entry of conversations.values()) if (entry.session === session) conversations.delete(entry.anchor);
}

function record(call, reply) {
  // Only agent conversations carry tools; titles and other side requests do not
  if (!call.body.tools?.length) return;
  const anchor = hash(`${textOf(call.body.messages[0].content)}\n${keyOf(call.body.messages.find(keyOf))}`);
  const known = conversations.get(anchor);
  const session = sessionOf(call) ?? (known ? null : adoptedSession(call));
  // A turn starts with the user's text. Other requests belong to a running turn; after its end they are Qwen's own,
  // such as the suggestion of the next message, which repeats the history and adds an instruction to it.
  if (!session && !known?.turnOpen) return;
  // Inside a turn the history ends with the tool results of this request: the reply's tool calls are not complete yet
  const open = reply.finish !== 'stop' || reply.calls.length > 0;
  const body = open ? call.body.messages : [...call.body.messages, replyMessage(reply)];
  const keys = keysOf(body);
  // A request that neither comes from the user nor continues the known history is a side request of the same agent
  if (known && !session && !startsWith(keys, known.keys)) return;
  const conversation = known ?? { anchor, summary: null, failures: 0, keys: [] };
  Object.assign(conversation, { at: Date.now(), session: session ?? conversation.session, call });
  conversations.set(anchor, conversation);
  if (!open && keys.length !== conversation.keys.length) conversation.failures = 0;
  Object.assign(conversation, {
    turnOpen: open,
    answered: false,
    reply: open ? conversation.reply : reply,
    body,
    history: listed(body),
    keys,
    tokens: (reply.usage?.prompt_tokens ?? 0) + (reply.usage?.completion_tokens ?? 0),
    threshold: thresholdOf(call.body.model),
  });
  if (open) {
    if (conversation.summary && !startsWith(keys, conversation.summary.keys)) conversation.summary = null;
    return;
  }
  // A rewound or edited history makes the prepared summary useless
  if (conversation.summary && !startsWith(keys, conversation.summary.keys)) conversation.summary = null;
  for (const other of conversations.values()) {
    if (other.answered && other !== conversation && other.session === conversation.session) conversations.delete(other.anchor);
  }
  const old = [...conversations.values()].sort((a, b) => b.at - a.at).slice(6);
  for (const entry of old) conversations.delete(entry.anchor);
}

function watch(call, response, finish) {
  if (!response.body) {
    finish();
    return response;
  }
  const [mine, theirs] = response.body.tee();
  readReply(mine, call.body.stream === true)
    .then((reply) => {
      if (settings.debug) {
        log(`request: ${call.body.messages.length} messages, ${call.body.tools?.length ?? 0} tools, status ${response.status}, `
          + `finish ${reply.finish}, ${reply.calls.length} calls, usage ${reply.usage?.prompt_tokens}+${reply.usage?.completion_tokens}`);
      }
      if (response.ok && !call.compaction) record(call, reply);
      if (response.ok && call.compaction && call.owner) noteCompacted(snapshotOf(reply.content), call.owner);
    })
    .catch((error) => error.name !== 'AbortError' && log(`a reply could not be read: ${error.stack}`))
    .finally(finish);
  return new Response(theirs, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function prepare(conversation) {
  const text = compactionText();
  if (!text) return;
  const { call, keys, tokens } = conversation;
  const body = {
    ...call.body,
    messages: [...conversation.body, { role: 'user', content: text }],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: COMPACT_MAX_OUTPUT_TOKENS,
  };
  delete body.max_completion_tokens;
  const controller = new AbortController();
  const messages = historyOf(conversation);
  const job = { conversation, controller, messages };
  const started = Date.now();
  conversation.attempted = tokens;
  preparing = job;
  // Beside a running turn the summary gives its slot back as soon as one of Qwen's requests has to wait for it
  if (conversation.turnOpen || busy) {
    job.watch = setInterval(() => {
      fetch(new URL('/metrics', call.url), { signal: AbortSignal.timeout(2000) }).then((response) => response.json())
        .then(({ live }) => {
          if (live?.queued && preparing === job) {
            log('summary gives its slot back: a request is waiting');
            controller.abort();
          }
        }).catch(() => {});
    }, 5000);
  }
  log(`summary started${conversation.turnOpen ? ' beside the running turn' : ''}: ${tokens} tokens, ${keys.length} messages`);
  job.done = (async () => {
    try {
      const response = await send(call.url, {
        method: 'POST', headers: call.headers, body: JSON.stringify(body), signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const reply = await readReply(response.body, true);
      const summary = snapshotOf(reply.content);
      if (reply.calls.length) throw new Error('the model called a tool');
      if (reply.finish !== 'stop') throw new Error(`the answer was cut (finish: ${reply.finish})`);
      if (!summary) throw new Error('no state snapshot in the answer');
      if (!startsWith(conversation.keys, keys)) throw new Error('the history changed while the summary was written');
      conversation.summary = { text: summary, keys, messages, tokens };
      log(`summary ready: ${reply.usage?.completion_tokens ?? '?'} tokens written in ${Math.round((Date.now() - started) / 1000)} s`);
    } catch (error) {
      if (controller.signal.aborted) {
        log(`summary stopped after ${Math.round((Date.now() - started) / 1000)} s`);
      } else {
        conversation.failures++;
        log(`summary failed: ${error.message}`);
      }
    } finally {
      clearInterval(job.watch);
      if (preparing === job) preparing = null;
    }
  })();
}

async function stopPreparing() {
  const job = preparing;
  if (!job) return;
  job.controller.abort();
  await Promise.race([job.done, new Promise((resolve) => setTimeout(resolve, 3000))]);
}

function schedule() {
  const now = Date.now();
  if (!settings.enabled || preparing || now < nextCheck) return;
  const quiet = now - lastActivity;
  const calm = !busy && quiet >= settings.quietSeconds * 1000;
  const idle = calm && quiet >= settings.prepareAfterIdleSeconds * 1000;
  const waiting = [...conversations.values()]
    // Only the user's own conversations: side requests and subagents are not compacted by the user
    .filter((entry) => entry.session && !entry.answered && entry.history?.length && entry.failures < 2)
    .sort((a, b) => b.at - a.at);
  for (const entry of waiting) {
    const { summary, tokens, threshold } = entry;
    if (tokens < settings.prepareAt * threshold) continue;
    if (summary?.keys.length === entry.keys.length) continue;
    // Near Qwen's threshold the summary is written at once, beside a running turn if there is one
    const urgent = tokens >= settings.prepareAtOnce * threshold;
    if (!urgent && (!idle || entry.turnOpen)) continue;
    // While the user is active, a recent summary plus the newer messages as text is still good enough
    const growth = busy || entry.turnOpen ? settings.reprepareGrowthInTurn : settings.reprepareGrowth;
    const last = Math.max(summary?.tokens ?? 0, entry.attempted ?? 0);
    if (!idle && last && tokens - last < growth * threshold) continue;
    // A summary started this close to Qwen's threshold would only make the compaction wait for it
    if (!idle && summary && tokens >= 0.95 * threshold) continue;
    nextCheck = now + 15000;
    isFree(entry.call.url, !idle).then((free) => {
      // The state may have changed during the check
      if (free && !preparing && !entry.answered && conversations.get(entry.anchor) === entry) prepare(entry);
    });
    return;
  }
}

// Whether a summary may start: never on an unloaded model, which it would load, and never while requests wait for a
// slot. Beside a running turn it takes a free slot of the engine; otherwise the engine must have no work at all.
async function isFree(url, beside) {
  try {
    const { live } = await (await fetch(new URL('/metrics', url), { signal: AbortSignal.timeout(2000) })).json();
    if (live.queued) return false;
    return beside ? Boolean(live.state) && live.state !== 'unloaded' : live.state === 'idle';
  } catch {
    return false;
  }
}

// Newer messages that the summary does not cover, as text inside the snapshot
function withLater(summary, later) {
  if (!later.length) return summary;
  const clip = (text, size) => (text.length > size ? `${text.slice(0, size)} [shortened from ${text.length} characters]` : text);
  const lines = [];
  for (const message of later) {
    if (message.role === 'tool') {
      lines.push(`[tool result ${message.tool_call_id}] ${clip(textOf(message.content), settings.maxToolResultChars)}`);
      continue;
    }
    const text = textOf(message.content).replace(HINT, '').trim();
    if (text) lines.push(`[${message.role}] ${text}`);
    for (const call of message.tool_calls ?? []) {
      lines.push(`[tool call ${call.id}] ${call.function?.name}(${clip(call.function?.arguments ?? '', 600)})`);
    }
  }
  const block = lines.join('\n');
  if (block.length > settings.maxLaterChars) return null;
  const at = summary.lastIndexOf('</state_snapshot>');
  return `${summary.slice(0, at)}    <messages_after_this_summary>
        <!-- These messages came after the summary above was written, so they are more recent: where they differ from current_work or next_step, they take precedence. Long tool results are shortened. -->
${block}
    </messages_after_this_summary>
${summary.slice(at)}`;
}

// The answer has no token usage: the numbers of the background request include its reasoning and the main system prompt,
// and Qwen makes its own estimate when they are missing
function synthetic(request, text) {
  const id = `chatcmpl-strata-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const { model } = request;
  if (!request.stream) {
    const body = { id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const chunk = (choices) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices })}\n\n`;
  const body = chunk([{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }])
    + chunk([{ index: 0, delta: {}, finish_reason: 'stop' }])
    + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// Status 400 with x-should-retry: false, so the OpenAI client of Qwen does not send the request again
const refusal = (message) => new Response(JSON.stringify({ error: { message, type: 'strata_compact' } }), {
  status: 400, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' },
});

// Answers Qwen's compaction request with a prepared summary, or returns null to let Strata write one
async function answerCompaction(call) {
  if (settings.debug) {
    log(`compaction request: ${call.body.messages.length} messages, system prompt is the summary prompt `
      + `${textOf(call.body.messages[0].content).includes('<state_snapshot>')}, hook rules ${call.body.messages.some((message) => textOf(message.content).includes('[strata-compact rules'))}`);
  }
  remember(call.last);
  const messages = listed(call.body.messages.slice(0, -1));
  const job = preparing;
  if (job && sameHistory(job.messages, messages)) {
    // An earlier summary plus the newer messages answers at once; a newer summary in progress is not awaited then
    const usable = [...conversations.values()].some(({ summary }) => summary && sameHistory(summary.messages, messages)
      && withLater(summary.text, messages.slice(summary.keys.length)));
    if (usable) {
      log('compaction requested while a newer summary is being written: the earlier one answers');
      await stopPreparing();
    } else {
      log('compaction requested while its summary is being written: waiting for it');
      await job.done;
    }
  }
  const fits = [...conversations.values()].filter((entry) => entry.history?.length && sameHistory(historyOf(entry), messages));
  // The idle compaction counts as such unless the history is known to belong to another conversation
  const idle = armed?.until > Date.now() && (!fits.length || fits.includes(armed.conversation));
  if (idle) armed = null;
  const prepared = [...conversations.values()]
    .filter(({ summary }) => summary && sameHistory(summary.messages, messages))
    .sort((a, b) => b.summary.keys.length - a.summary.keys.length);
  for (const conversation of prepared.slice(0, 1)) {
    const { summary } = conversation;
    const later = messages.slice(summary.keys.length);
    const text = withLater(summary.text, later);
    if (!text) {
      log(`compaction: ${later.length} newer messages do not fit beside the summary; Qwen writes its own`);
      break;
    }
    conversation.answered = true;
    // If Qwen does not accept the answer inside the conversation, it asks again in the dedicated form, which is the last
    if (call.dedicated) conversation.summary = null;
    log(`compaction answered at once${idle ? ' (idle)' : ''}: ${messages.length} messages, ${later.length} after the summary`);
    noteCompacted(summary.text, conversation.session);
    return synthetic(call.body, text);
  }
  // A compaction started during the user's absence never runs on the GPU: it was meant only for a prepared summary
  if (idle) {
    log('idle compaction refused: the session has no prepared summary');
    return refusal('No prepared summary for this session; the history is unchanged.');
  }
  log(`compaction passed to Strata: no prepared summary covers these ${messages.length} messages`);
  // Qwen replaces this history now, so a summary of it is no longer needed
  for (const entry of fits) entry.answered = true;
  // The summary that the engine writes is read in watch(), so the conversation that follows keeps its session
  call.owner = fits.find((entry) => entry.session)?.session ?? null;
  return null;
}

// Qwen's own copy of undici without timeouts, as Qwen uses it: a long prompt read must not end at the 300 s limit of the
// global fetch of Node.js
let send = (url, init) => fetch(url, init);
try {
  const dir = join(dirname(process.execPath), '..', 'lib', 'chunks');
  const name = readdirSync(dir).find((item) => /^undici-[A-Z0-9]+\.js$/i.test(item));
  const undici = (await import(pathToFileURL(join(dir, name)).href)).default;
  const agent = new undici.Agent({ headersTimeout: 0, bodyTimeout: 0, keepAliveTimeout: 60000 });
  send = (url, init) => undici.fetch(url, { ...init, dispatcher: agent });
} catch (error) {
  log(`Qwen's undici is not available, so the global fetch is used: ${error.message}`);
}

// Handles one model request of an agent
async function forward(url, init) {
  const call = settings.enabled ? inspect(url, init) : null;
  if (!call) return send(url, init);
  busy++;
  lastActivity = Date.now();
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    busy--;
    lastActivity = Date.now();
  };
  try {
    try {
      if (call.compaction) {
        const answer = await answerCompaction(call);
        if (answer) {
          finish();
          return answer;
        }
      }
    } catch (error) {
      log(`error, the request goes to Strata unchanged: ${error.stack}`);
    }
    return watch(call, await send(url, init), finish);
  } catch (error) {
    finish();
    throw error;
  }
}

setInterval(() => {
  try {
    schedule();
  } catch (error) {
    log(`scheduler error: ${error.stack}`);
  }
}, 2000).unref();

// When a session of a given size may be tried again
const attempted = new Map();

// The session to compact now: idle long enough, large enough, with a summary of its whole history
function due() {
  if (!settings.enabled || preparing || busy) return null;
  if (Date.now() - Math.max(lastActivity, lastSeen) < settings.idleCompactAfterSeconds * 1000) return null;
  const entry = [...conversations.values()]
    .sort((a, b) => b.at - a.at)
    .find((item) => item.session && !item.answered && !item.turnOpen && item.summary?.keys.length === item.keys.length
      && item.tokens >= settings.idleCompactAt * item.threshold
      && !(attempted.get(`${item.session}:${item.tokens}`) > Date.now()));
  return entry ? { session: entry.session, tokens: entry.tokens, conversation: entry } : null;
}

// After the user's absence the session gets the same /compress command that Qwen's "Compress context" button sends;
// its compaction request is then answered from the prepared summary
async function compactIdle() {
  const target = due();
  if (!target || !port) return;
  const key = `${target.session}:${target.tokens}`;
  const first = !attempted.has(key);
  attempted.set(key, Infinity);
  armed = { conversation: target.conversation, until: Date.now() + 15000 };
  if (first) log(`idle compaction: ${target.tokens} tokens in session ${target.session}`);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/session/${encodeURIComponent(target.session)}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ prompt: [{ type: 'text', text: '/compress' }] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      armed = null;
      // Qwen unloads a session that no page shows; it can be compacted after the user opens it again
      if (response.status === 404) attempted.set(key, Date.now() + 60000);
      if (first) log(`idle compaction not started: Qwen answered ${response.status} ${(await response.text()).slice(0, 200)}`);
    }
  } catch (error) {
    log(`idle compaction not confirmed: ${error.message}`);
  }
}

setInterval(() => compactIdle().catch((error) => log(`idle compaction error: ${error.stack}`)), 15000).unref();

// The agents of Qwen Code run in child processes that Qwen starts with the Node.js flags of this process
const AGENT = pathToFileURL(join(HERE, 'strata-compact-agent.mjs')).href;
if (settings.enabled && !process.execArgv.some((flag) => flag.includes('strata-compact-agent'))) process.execArgv.push(`--import=${AGENT}`);

// The agents find this process through a file named after its process id, which is their parent process id
const token = randomUUID();
const PROXY = join(DATA, `proxy-${process.pid}.json`);
for (const name of readdirSync(DATA).filter((item) => /^proxy-\d+\.json$/.test(item))) {
  try {
    process.kill(Number(name.slice(6, -5)), 0);
  } catch (error) {
    if (error.code === 'ESRCH') unlinkSync(join(DATA, name));
  }
}
process.on('exit', () => {
  try {
    unlinkSync(PROXY);
  } catch {}
});

const SKIP_IN = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'accept-encoding']);
const SKIP_OUT = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive']);

// Passes an agent's model request through forward() and streams the answer back
async function relay(request, response) {
  const fail = (status, message) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message, type: 'strata_compact' } }));
  };
  let target = null;
  try {
    target = new URL(request.headers['x-strata-target']);
  } catch {}
  if (request.headers['x-strata-token'] !== token || !target || !LOOPBACK.has(target.hostname)
    || !target.pathname.endsWith('/chat/completions')) {
    request.resume();
    return fail(403, 'Forbidden');
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (!SKIP_IN.has(name) && !name.startsWith('x-strata-')) headers[name] = value;
  }
  const controller = new AbortController();
  response.on('close', () => {
    if (!response.writableFinished) controller.abort();
  });
  const init = { method: 'POST', headers, body: Buffer.concat(chunks).toString('utf8'), signal: controller.signal };
  let answer;
  try {
    answer = await forward(target.href, init);
  } catch (error) {
    if (controller.signal.aborted) return response.destroy();
    // Qwen repeats a failed request by itself
    return fail(502, [error.message, error.cause?.message].filter(Boolean).join(': '));
  }
  const out = {};
  answer.headers.forEach((value, name) => {
    if (!SKIP_OUT.has(name)) out[name] = value;
  });
  response.writeHead(answer.status, out);
  try {
    if (answer.body) for await (const chunk of answer.body) response.write(chunk);
    response.end();
  } catch {
    response.destroy();
  }
}

// Reads the text of a prompt as the HTTP parser hands the body to Qwen, without taking it from Qwen
function notePrompt(request, session) {
  const push = request.push;
  const parts = [];
  let size = 0;
  request.push = function (chunk, encoding) {
    if (chunk === null) {
      request.push = push;
      try {
        const blocks = size <= 65536 ? JSON.parse(Buffer.concat(parts).toString('utf8')).prompt : null;
        const text = Array.isArray(blocks)
          ? blocks.filter((block) => block?.type === 'text').map((block) => block.text).join('\n') : '';
        if (/^\s*\/(?:rewind|restore|undo)\b/.test(text)) forget(session);
        else if (text.trim() && !text.trimStart().startsWith('/')) {
          if (settings.debug) log(`prompt: session ${session.slice(0, 8)}, ${text.length} characters`);
          prompts.unshift({ session, text: plain(text) });
          prompts.length = Math.min(prompts.length, 20);
        }
      } catch {}
    } else if (size <= 65536) {
      const buffer = Buffer.from(chunk, typeof chunk === 'string' ? encoding : undefined);
      parts.push(buffer);
      size += buffer.length;
    }
    return push.call(this, chunk, encoding);
  };
}

// Tells the agents where to send their requests
function publish(value) {
  if (value === port) return;
  port = value;
  try {
    writeFileSync(PROXY, JSON.stringify({ port, token }));
  } catch (error) {
    log(`the agents cannot be connected: ${error.message}`);
  }
}

// What the user does in Qwen's page: the actions that show their presence, the text of a prompt, a rewind
const ACTION = /^\/session(?:\/([^/?]+)\/(prompt|load|resume|rewind|cancel|mid-turn-message|messages\/delete))?(?:\?|$)/;
function noteAction(request, [, id, action]) {
  lastSeen = Date.now();
  if (!id) return;
  const session = decodeURIComponent(id);
  if (action === 'rewind' || action === 'messages/delete') forget(session);
  if (action !== 'prompt') return;
  // The server that receives prompts is Qwen's own one; its port and credentials serve for compactIdle()
  publish(request.socket.localPort);
  const { authorization, cookie } = request.headers;
  auth = { ...(authorization && { Authorization: authorization }), ...(cookie && { Cookie: cookie }) };
  notePrompt(request, session);
}

const emit = http.Server.prototype.emit;
if (settings.enabled) http.Server.prototype.emit = function (event, request, response, ...rest) {
  if (event !== 'request') return emit.call(this, event, request, response, ...rest);
  if (!port && LOOPBACK.has(request.socket.localAddress?.replace(/^::ffff:/, ''))) publish(request.socket.localPort);
  const action = request.method === 'POST' && ACTION.exec(request.url);
  if (action) {
    try {
      noteAction(request, action);
    } catch (error) {
      log(`an action was not read: ${error.message}`);
    }
  }
  if (request.method === 'POST' && request.url === '/strata-compact/chat') {
    relay(request, response).catch((error) => {
      log(`relay failed: ${error.stack}`);
      response.destroy();
    });
    return true;
  }
  return emit.call(this, event, request, response, ...rest);
};

globalThis.strataCompact = {
  status: () => ({
    preparing: Boolean(preparing),
    due: Boolean(due()),
    busy,
    quietSeconds: Math.round((Date.now() - lastActivity) / 1000),
    conversations: [...conversations.values()].map((entry) => ({
      tokens: entry.tokens ?? null,
      threshold: entry.threshold ? Math.round(entry.threshold) : null,
      messages: entry.keys.length,
      turnOpen: Boolean(entry.turnOpen),
      summary: entry.summary ? entry.summary.keys.length : null,
      session: Boolean(entry.session),
      failures: entry.failures,
    })),
  }),
};
log(`loaded (enabled: ${settings.enabled})`);

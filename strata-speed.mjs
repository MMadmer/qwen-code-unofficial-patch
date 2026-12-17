import { execFile } from 'node:child_process';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const STRATA = process.env.STRATA_URL ?? 'http://127.0.0.1:8091';
const START_TASK = 'QuasarQwen4';
const CACHE_MS = 900;
const TIMEOUT_MS = 1500;
const START_TIMEOUT_MS = 60_000;
const LOAD_TIMEOUT_MS = 280_000;
const SCRIPT_TAG = '<script src="/strata-speed.js" defer></script>';

let cached = { at: 0, value: Promise.resolve({ state: 'offline' }) };
let pending = null;

async function read() {
  try {
    const response = await fetch(`${STRATA}/metrics`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const { live, requests } = await response.json();
    return {
      state: live?.state ?? 'idle',
      rate: live?.tok_s ?? live?.tok_s_mean ?? null,
      read: live?.prompt_read ?? null,
      total: live?.prompt_total ?? null,
      last: requests?.find((r) => r.decode_tok_s > 0)?.decode_tok_s ?? null,
    };
  } catch {
    return { state: 'offline' };
  }
}

async function current() {
  if (Date.now() - cached.at > CACHE_MS) cached = { at: Date.now(), value: read() };
  const value = { ...(await cached.value), summary: Boolean(globalThis.strataCompact?.status().preparing) };
  return pending ? { ...value, state: pending } : value;
}

const isOffline = async () => (await read()).state === 'offline';

async function startServer() {
  await new Promise((resolve, reject) => {
    execFile('schtasks.exe', ['/run', '/tn', START_TASK], { windowsHide: true }, (error) => (error ? reject(error) : resolve()));
  });
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (await isOffline()) {
    if (Date.now() > deadline) throw new Error('The Quasar server did not start');
    await delay(500);
  }
}

async function control(action) {
  if (pending) return { status: 409, message: 'Another action is in progress' };
  pending = action === 'load' ? 'loading' : 'unloading';
  try {
    if (await isOffline()) {
      if (action === 'unload') return { status: 200, message: 'not loaded' };
      await startServer();
    }
    const response = await fetch(`${STRATA}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, message: body.error?.message ?? body.status ?? '' };
  } catch (error) {
    return { status: 502, message: error.message };
  } finally {
    pending = null;
    cached.at = 0;
  }
}

// Runs in the page. The speed is drawn through a CSS variable, and the button is appended last to the input toolbar,
// so the elements that React owns stay untouched.
function panel() {
  const root = document.documentElement;
  const words = {
    ru: {
      now: 'сейчас', summary: 'сводка в фоне', unit: 'ток/с', reading: 'читает', last: 'последний ответ',
      load: 'Загрузить модель', unload: 'Выгрузить модель', loading: 'Загрузка модели…', unloading: 'Выгрузка модели…',
      failed: 'Не удалось', busy: 'Модель отвечает. Чтобы выгрузить её, остановите ответ.',
      loadHint: 'Загрузить локальную модель в память', unloadHint: 'Освободить видеопамять и оперативную память',
    },
    en: {
      now: 'now', summary: 'background summary', unit: 'tok/s', reading: 'reading', last: 'last answer',
      load: 'Load model', unload: 'Unload model', loading: 'Loading model…', unloading: 'Unloading model…',
      failed: 'Failed', busy: 'The model is answering. Stop the answer to unload it.',
      loadHint: 'Load the local model into memory', unloadHint: 'Free the video memory and RAM',
    },
  };
  const language = () => (root.lang.startsWith('ru') ? words.ru : words.en);
  let smooth = null;
  let requested = null;
  let failure = null;

  const style = document.createElement('style');
  style.textContent = `
    [data-web-shell-composer-usage] > button::after{content:var(--strata-speed,none);white-space:nowrap;color:var(--foreground)}
    #strata-model{order:-1;flex:none;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px;
      border:0;border-radius:6px;background:none;color:var(--muted-foreground);font:inherit;font-size:12px;white-space:nowrap;cursor:pointer}
    #strata-model.floating{position:fixed;right:12px;bottom:12px;z-index:50;background:var(--background)}
    #strata-model:hover:enabled,#strata-model:focus-visible{background:var(--accent);color:var(--foreground)}
    #strata-model:disabled{cursor:default}
    #strata-model[data-state=on]:disabled{opacity:.5}
    #strata-model::before{content:'';width:7px;height:7px;border-radius:50%;background:currentColor;opacity:.45}
    #strata-model[data-state=on]::before{background:#22c55e;opacity:1}
    #strata-model[data-state=wait]::before{background:#f59e0b;opacity:1;animation:strata-wait 1s ease-in-out infinite alternate}
    #strata-model[data-state=failed]::before{background:#ef4444;opacity:1}
    @keyframes strata-wait{to{opacity:.25}}`;
  document.head.append(style);

  const button = document.createElement('button');
  button.id = 'strata-model';
  button.type = 'button';

  // If a Qwen update removes the toolbar this looks for, the button moves to the corner of the window
  let missing = 0;
  const attach = () => {
    const place = document.querySelector('[data-web-shell-toolbar-leading]')?.nextElementSibling;
    if (place) {
      missing = 0;
      button.classList.remove('floating');
      if (button.parentElement !== place) place.append(button);
    } else if (missing > 5 && !button.isConnected) {
      button.classList.add('floating');
      document.body.append(button);
    }
  };
  const countMissing = () => {
    const composer = document.querySelector('textarea,[contenteditable=true]');
    missing = composer && !document.querySelector('[data-web-shell-toolbar-leading]') ? missing + 1 : 0;
    if (!missing && button.classList.contains('floating')) button.remove();
  };

  const describe = (s) => {
    const t = language();
    if (s.state === 'generating' && s.rate) {
      smooth = smooth ? smooth * 0.7 + s.rate * 0.3 : s.rate;
      return `${s.summary ? t.summary : t.now} ${Math.round(smooth)} ${t.unit}`;
    }
    smooth = null;
    if (s.state === 'reading' && s.summary) return t.summary;
    if (s.state === 'reading') return s.total ? `${t.reading} ${Math.round((100 * s.read) / s.total)}%` : t.reading;
    if (s.state === 'idle' && s.last) return `${t.last} ${Math.round(s.last)} ${t.unit}`;
    return '';
  };

  const draw = (state) => {
    const t = language();
    const waiting = requested ?? (state === 'loading' || state === 'unloading' ? state : null);
    const unloaded = state === 'offline' || state === 'unloaded';
    const set = (view, text, title, disabled) => {
      if (button.textContent !== text) button.textContent = text;
      button.dataset.state = view;
      button.title = title;
      button.disabled = disabled;
    };
    button.dataset.action = unloaded ? 'load' : 'unload';
    if (waiting) set('wait', t[waiting], '', true);
    else if (failure) set('failed', t.failed, failure, false);
    else if (unloaded) set('off', t.load, t.loadHint, false);
    else if (state === 'idle') set('on', t.unload, t.unloadHint, false);
    else set('on', t.unload, t.busy, true);
  };

  const update = async () => {
    if (document.hidden) return;
    let value = { state: 'offline' };
    try {
      const response = await fetch('/strata-speed.json', { cache: 'no-store' });
      if (response.ok) value = await response.json();
    } catch {}
    const text = describe(value);
    if (text) root.style.setProperty('--strata-speed', JSON.stringify(`· ${text}`));
    else root.style.removeProperty('--strata-speed');
    draw(value.state);
    countMissing();
    attach();
  };

  button.addEventListener('click', async () => {
    const { action } = button.dataset;
    requested = `${action}ing`;
    failure = null;
    draw('');
    try {
      const response = await fetch(`/strata-model/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!response.ok) failure = (await response.json()).message || `HTTP ${response.status}`;
    } catch (error) {
      failure = error.message;
    }
    requested = null;
    if (failure) setTimeout(() => { failure = null; }, 6000);
    update();
  });

  // Opening another chat rebuilds the toolbar, so the button returns to it at once
  new MutationObserver(attach).observe(document.body, { childList: true, subtree: true });
  update();
  setInterval(update, 1000);
}

const json = (value, status = 200) => [status, 'application/json', JSON.stringify(value)];
const routes = {
  'GET /strata-speed.json': async () => json(await current()),
  'GET /strata-speed.js': async () => [200, 'text/javascript; charset=utf-8', `(${panel})();`],
  'POST /strata-model/load': () => change('load'),
  'POST /strata-model/unload': () => change('unload'),
  'GET /strata-compact.json': async () => json(globalThis.strataCompact?.status() ?? {}),
};

async function change(action) {
  const { status, message } = await control(action);
  return json({ message }, status);
}

// Only the Qwen page itself may load or unload the model: another site can send neither this origin nor a loopback host
function isOwnPage({ headers }) {
  const { host = '', origin } = headers;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)
    && origin === `http://${host}`
    && headers['content-type']?.startsWith('application/json');
}

// Adds the script to the Qwen page while it is being sent. Other answers pass through unchanged.
function addScript(request, response) {
  // The page must come whole and uncompressed, and never as "not modified"
  for (const name of ['accept-encoding', 'if-none-match', 'if-modified-since', 'range']) delete request.headers[name];
  const { write, end } = response;
  const chunks = [];
  const isPage = () => !response.headersSent
    && String(response.getHeader('content-type')).startsWith('text/html')
    && !response.getHeader('content-encoding');
  const keep = (chunk, encoding) => {
    if (chunk && typeof chunk !== 'function') chunks.push(Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
  };
  const restore = () => Object.assign(response, { write, end });

  response.write = (chunk, encoding, callback) => {
    if (!isPage()) return restore().write(chunk, encoding, callback);
    keep(chunk, encoding);
    const done = typeof encoding === 'function' ? encoding : callback;
    if (done) process.nextTick(done);
    return true;
  };
  response.end = (chunk, encoding, callback) => {
    const page = isPage();
    restore();
    if (!page) return response.end(chunk, encoding, callback);
    keep(chunk, encoding);
    const html = Buffer.concat(chunks).toString('utf8');
    const changed = html.replace('</head>', `${SCRIPT_TAG}</head>`);
    if (changed === html) console.error('[strata mod] the page has no </head>, the panel is not shown');
    for (const name of ['etag', 'last-modified', 'accept-ranges', 'transfer-encoding']) response.removeHeader(name);
    response.setHeader('Content-Length', Buffer.byteLength(changed));
    return response.end(changed, [chunk, encoding, callback].find((value) => typeof value === 'function'));
  };
}

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, request, response, ...rest) {
  const route = event === 'request' && routes[`${request.method} ${request.url}`];
  if (!route) {
    if (event === 'request' && request.method === 'GET' && request.headers.accept?.includes('text/html')) addScript(request, response);
    return emit.call(this, event, request, response, ...rest);
  }
  request.resume();
  const answer = request.method === 'GET' || isOwnPage(request) ? route() : Promise.resolve(json({ message: 'Forbidden' }, 403));
  answer.then(([status, type, body]) => {
    response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(body);
  });
  return true;
};

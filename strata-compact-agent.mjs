// Loaded into the agent processes of Qwen Code (lib/cli.js --acp) through the --import flag that strata-compact.mjs
// adds to the Node.js flags of Qwen's engine, which starts its agents with those flags. The agent's requests to the
// local model then go through the engine process, where strata-compact.mjs sees them. When the engine process cannot
// be reached, the requests go straight to the model as before.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const main = process.argv[1] ?? '';

// Only Qwen Code's own processes: a program that an agent runs with Node.js does not get these flags
if (/[\\/]qwen-code[\\/]lib[\\/]cli\.js$/i.test(main)) {
  const file = new URL(`./compact/proxy-${process.ppid}.json`, import.meta.url);
  let proxy = null;

  const locate = () => {
    try {
      const { port, token } = JSON.parse(readFileSync(file, 'utf8'));
      return { url: `http://127.0.0.1:${port}/strata-compact/chat`, token };
    } catch {
      return null;
    }
  };

  const targetOf = (input, init) => {
    try {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const post = (init?.method ?? 'GET').toUpperCase() === 'POST' && typeof init.body === 'string';
      return post && LOOPBACK.has(url.hostname) && url.pathname.endsWith('/chat/completions') ? url.href : null;
    } catch {
      return null;
    }
  };

  // Qwen's own dispatcher stays in the request: it has no timeouts, which a long prompt read needs
  const wrap = (fetch) => {
    const wrapped = async (input, init) => {
      const target = targetOf(input, init);
      proxy ??= target ? locate() : null;
      if (!target || !proxy) return fetch(input, init);
      const headers = new Headers(init.headers);
      headers.set('x-strata-target', target);
      headers.set('x-strata-token', proxy.token);
      try {
        return await fetch(proxy.url, { ...init, headers });
      } catch (error) {
        // Only a request that did not reach the engine process is sent to the model directly
        if ((error.cause?.code ?? error.code) !== 'ECONNREFUSED') throw error;
        proxy = null;
        return fetch(input, init);
      }
    };
    wrapped.strataCompact = true;
    return wrapped;
  };

  // Qwen sends model requests with its bundled undici, whose module object is shared by the whole process
  try {
    const chunks = join(dirname(main), 'chunks');
    for (const name of readdirSync(chunks).filter((item) => /^undici-[A-Z0-9]+\.js$/i.test(item))) {
      const undici = (await import(pathToFileURL(join(chunks, name)).href)).default;
      if (typeof undici?.fetch === 'function' && !undici.fetch.strataCompact) undici.fetch = wrap(undici.fetch);
    }
  } catch {}
  globalThis.fetch = wrap(globalThis.fetch);
}

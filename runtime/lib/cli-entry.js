// Qwen Code Desktop starts this file instead of its own entry, because QWEN_DESKTOP_RUNTIME_DIR points to the folder above.
// The folder "node" beside "lib" is a junction to the Node.js of the installed Qwen, so its real path leads to the real entry.
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

process.execPath = realpathSync(process.execPath);
const entry = join(dirname(process.execPath), '..', 'lib', 'cli-entry.js');
process.argv[1] = entry;
delete process.env.QWEN_DESKTOP_RUNTIME_DIR;

// The Qwen installer stops a leftover engine by the path of its node.exe and does not recognize the path of this folder.
// So the engine ends by itself soon after the Qwen window is gone.
if (process.env.QWEN_CODE_DESKTOP === '1' && process.argv[2] === 'serve') {
  const parent = process.ppid;
  const timer = setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch (error) {
      if (error.code !== 'ESRCH') return;
      clearInterval(timer);
      setTimeout(() => process.exit(0), 3000);
      process.emit('SIGTERM', 'SIGTERM');
    }
  }, 1000);
  timer.unref();
}

// A failure of the mod never stops Qwen: it starts without the mod then
if (process.argv[2] === 'serve') {
  await import('../../strata-speed.mjs').catch((error) => console.error(`[strata mod] not loaded: ${error.stack}`));
  await import('../../strata-compact.mjs').catch((error) => console.error(`[strata compact] not loaded: ${error.stack}`));
}
await import(pathToFileURL(entry).href);

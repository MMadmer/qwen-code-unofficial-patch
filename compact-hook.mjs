// Qwen Code runs this script before it compacts a session (PreCompact hook) and adds its output to the summary prompt.
// install.ps1 runs it with --install or --remove to change the hook entry in Qwen's user settings.
import { copyFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = 'strata-compact-rules';
const action = process.argv[2];

if (action === '--install' || action === '--remove') {
  const path = join(homedir(), '.qwen', 'settings.json');
  const text = readFileSync(path, 'utf8');
  const settings = JSON.parse(text);

  const groups = (settings.hooks?.PreCompact ?? [])
    .map((group) => ({ ...group, hooks: (group.hooks ?? []).filter((hook) => hook.name !== NAME) }))
    .filter((group) => group.hooks.length);
  if (action === '--install') {
    const script = fileURLToPath(import.meta.url);
    const command = fileURLToPath(new URL('./runtime/node/node.exe', import.meta.url));
    groups.push({ hooks: [{ type: 'command', name: NAME, command, args: [script], timeout: 10 }] });
  }

  const { PreCompact, ...others } = settings.hooks ?? {};
  const hooks = groups.length ? { ...others, PreCompact: groups } : others;
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;

  const changed = `${JSON.stringify(settings, null, 2)}\n`;
  if (changed.trim() !== text.trim()) {
    if (!text.includes(NAME)) copyFileSync(path, `${path}.before-strata-compact`);
    writeFileSync(`${path}.strata-new`, changed);
    renameSync(`${path}.strata-new`, path);
  }
} else {
  process.stdout.write(readFileSync(new URL('./compact/instructions.txt', import.meta.url), 'utf8'));
}

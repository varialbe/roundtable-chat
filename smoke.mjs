import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createAdapters, order, names } from './adapters.mjs';

const cwd = fileURLToPath(new URL('./workspace', import.meta.url));
mkdirSync(cwd, { recursive: true });
const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
const adapters = createAdapters(config, cwd);
await Promise.all(order.map(async id => {
  const adapter = adapters[id];
  if (!adapter.info.online) {
    console.warn(`${names[id]}: offline (executable missing)`);
    return;
  }
  try {
    let count = 0, text = '';
    for await (const delta of adapter.send(
      `Recent group chat:\n[Mateen]: Sag bitte genau: Moin ${names[id]}.`,
      adapter.select(),
    )) {
      if (delta) count++;
      text += delta;
    }
    if (!text.trim()) throw new Error('Empty reply');
    console.log(`${names[id]}: OK (${count} chunks) · ${text.trim()}`);
  } catch (issue) {
    console.error(`${names[id]}: FAILED · ${issue.message}`);
    process.exitCode = 1;
  }
}));

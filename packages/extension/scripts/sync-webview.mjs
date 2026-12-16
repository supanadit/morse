import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const extensionRoot = join(here, '..');
const source = join(extensionRoot, '..', 'web', 'dist', 'web', 'browser');
const target = join(extensionRoot, 'media', 'webview');

try {
  await stat(join(source, 'index.html'));
} catch {
  console.error(
    `[extension] Missing built web UI at ${source}.\n` +
      `            Run "npm run build -w web" first.`,
  );
  process.exit(1);
}

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
await cp(source, target, { recursive: true });
console.log(`[extension] Synced webview bundle -> ${target}`);

import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const indexPath = join(here, '..', 'media', 'webview', 'index.html');

try {
  await stat(indexPath);
  console.log(`[extension] Verified webview bundle at ${indexPath}`);
} catch {
  console.error(
    `[extension] Missing ${indexPath}. Run "npm run build -w web && npm run sync-webview -w morse" before packaging.`,
  );
  process.exit(1);
}

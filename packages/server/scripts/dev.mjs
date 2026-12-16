import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, 'dist', 'main.js');
const watchPaths = [
  join(root, 'dist'),
  join(root, '..', 'engines', 'dist'),
  join(root, '..', 'core', 'dist'),
  join(root, '..', 'protocol', 'dist'),
];

const compiler = spawn('npx', ['nest', 'build', '--watch'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

let runner;
let shuttingDown = false;

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (runner && !runner.killed) runner.kill();
  if (!compiler.killed) compiler.kill();
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

compiler.on('exit', (code) => {
  if (!shuttingDown) shutdown(code ?? 1);
});

async function waitForEntry() {
  while (!shuttingDown) {
    try {
      await access(entry);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

await waitForEntry();
if (!shuttingDown) {
  runner = spawn(
    process.execPath,
    [
      '--watch-preserve-output',
      ...watchPaths.map((p) => `--watch-path=${p}`),
      entry,
    ],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );
  runner.on('exit', (code) => {
    if (!shuttingDown) shutdown(code ?? 1);
  });
}

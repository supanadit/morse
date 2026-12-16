import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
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

let runner = null;
let runnerStopping = false;
let shuttingDown = false;
let restartTimer = null;
let restartInFlight = false;
let restartQueued = false;
const activeWatchers = new Map();

function stopRunner() {
  return new Promise((resolve) => {
    if (!runner || runner.exitCode !== null || runner.killed) {
      runner = null;
      resolve();
      return;
    }
    runnerStopping = true;
    const target = runner;
    const forceTimer = setTimeout(() => {
      try {
        target.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
    }, 3000);
    target.once('exit', () => {
      clearTimeout(forceTimer);
      if (runner === target) runner = null;
      runnerStopping = false;
      resolve();
    });
    target.kill();
  });
}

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

async function startRunner() {
  await waitForEntry();
  if (shuttingDown) return;
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    stdio: 'inherit',
  });
  runner = child;
  child.on('exit', (code) => {
    if (runner === child) {
      runner = null;
    }
    if (!shuttingDown && !runnerStopping && code !== 0) {
      console.error(
        `[server:dev] Process exited with code ${code ?? 1}; waiting for file changes...`,
      );
    }
  });
}

async function restartRunner() {
  if (shuttingDown) return;
  if (restartInFlight) {
    restartQueued = true;
    return;
  }
  restartInFlight = true;
  try {
    do {
      restartQueued = false;
      await stopRunner();
      await startRunner();
    } while (restartQueued && !shuttingDown);
  } finally {
    restartInFlight = false;
  }
}

function scheduleRestart() {
  if (shuttingDown) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    void restartRunner();
  }, 180);
}

function attachWatchers() {
  for (const dir of watchPaths) {
    if (activeWatchers.has(dir)) continue;
    try {
      const watcher = watch(dir, { recursive: true }, (_event, filename) => {
        if (!filename) {
          scheduleRestart();
          return;
        }
        if (
          filename.endsWith('.js') ||
          filename.endsWith('.mjs') ||
          filename.endsWith('.cjs') ||
          filename.endsWith('.json')
        ) {
          scheduleRestart();
        }
      });
      watcher.on('error', () => {
        activeWatchers.delete(dir);
        try {
          watcher.close();
        } catch {
          // Ignore close error.
        }
      });
      activeWatchers.set(dir, watcher);
    } catch {
      // Directory may not exist yet (or was temporarily deleted); retried by interval.
    }
  }
}

const watcherHealthInterval = setInterval(() => {
  if (!shuttingDown) attachWatchers();
}, 1000);

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(watcherHealthInterval);
  if (restartTimer) clearTimeout(restartTimer);
  for (const watcher of activeWatchers.values()) {
    try {
      watcher.close();
    } catch {
      // Ignore.
    }
  }
  activeWatchers.clear();
  await stopRunner();
  if (!compiler.killed) compiler.kill();
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

compiler.on('exit', (code) => {
  if (!shuttingDown) void shutdown(code ?? 1);
});

attachWatchers();
await startRunner();

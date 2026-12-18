import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const npmExecPath = process.env.npm_execpath;
const runNpm = (args, options = {}) => {
  if (npmExecPath) {
    return execFileSync(process.execPath, [npmExecPath, ...args], options);
  }
  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const cmdArgs = process.platform === 'win32' ? ['/d', '/s', '/c', 'npm', ...args] : args;
  return execFileSync(cmd, cmdArgs, options);
};

const tempDir = mkdtempSync(join(tmpdir(), 'morse-cli-'));

try {
  const packOutput = runNpm(
    ['pack', './packages/morse-web', '--pack-destination', tempDir],
    { encoding: 'utf8' },
  );
  const tarballName = packOutput.trim().split(/\r?\n/).pop();
  if (!tarballName) {
    throw new Error('npm pack did not produce a tarball filename');
  }

  runNpm(['install', '-g', join(tempDir, tarballName)], { stdio: 'inherit' });
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

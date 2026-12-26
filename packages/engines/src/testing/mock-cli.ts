import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Writes an executable mock Node ESM CLI script that works on both POSIX
 * (executable shebang `.mjs`) and Windows (`.cmd` shim invoking `process.execPath`).
 */
export async function writeMockNodeCli(
  dir: string,
  baseName: string,
  esmSource: string,
): Promise<string> {
  const scriptPath = join(dir, `${baseName}.mjs`);
  await writeFile(scriptPath, `#!/usr/bin/env node\n${esmSource}`, 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = join(dir, `${baseName}.cmd`);
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "%~dp0${baseName}.mjs" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }

  await chmod(scriptPath, 0o755);
  return scriptPath;
}

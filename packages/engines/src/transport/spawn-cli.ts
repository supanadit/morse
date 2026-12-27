import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileOptionsWithStringEncoding,
  type SpawnOptions,
} from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, extname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface CliInvocation {
  file: string;
  args: string[];
  windowsHide: boolean;
  windowsVerbatimArguments?: boolean;
}

/**
 * Resolves a command name on Windows against `PATH` and `PATHEXT` so native
 * `.exe` binaries can be spawned directly without a shell wrapper.
 */
export function resolveCliExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') {
    return command;
  }
  if (extname(command)) {
    return command;
  }
  if (command.includes('\\') || command.includes('/')) {
    return command;
  }
  const pathValue = env['PATH'] ?? env['Path'] ?? '';
  if (!pathValue) {
    return command;
  }
  const pathext = (env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM')
    .split(';')
    .filter(Boolean);
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of pathext) {
      const candidate = join(dir, `${command}${ext.toLowerCase()}`);
      if (existsSync(candidate)) {
        return candidate;
      }
      const candidateUpper = join(dir, `${command}${ext.toUpperCase()}`);
      if (existsSync(candidateUpper)) {
        return candidateUpper;
      }
    }
  }
  return command;
}

/**
 * Safely quotes a single argument for `cmd.exe /d /s /c` invocation without
 * passing raw arg arrays with `shell: true` (avoids Node DEP0190).
 */
export function quoteWindowsCmdArg(arg: string): string {
  if (arg.length === 0) {
    return '""';
  }
  if (!/[\s"&|<>^()%!]/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Builds a shell-safe spawn/execFile invocation. On Windows, `.cmd`/`.bat`
 * wrappers (and unresolved bare commands) are routed through `cmd.exe /d /s /c`
 * with `shell: false` and `windowsVerbatimArguments: true`.
 */
export function buildCliInvocation(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CliInvocation {
  if (platform !== 'win32') {
    return {
      file: command,
      args: [...args],
      windowsHide: false,
    };
  }

  const resolved = resolveCliExecutable(command, env, platform);
  if (/\.exe$/i.test(resolved)) {
    return {
      file: resolved,
      args: [...args],
      windowsHide: true,
    };
  }

  if (/\.(cmd|bat)$/i.test(resolved) || !extname(resolved)) {
    const cmdExe = env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe';
    const commandLine = [resolved, ...args]
      .map((part) => quoteWindowsCmdArg(part))
      .join(' ');
    return {
      file: cmdExe,
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      windowsHide: true,
      windowsVerbatimArguments: true,
    };
  }

  return {
    file: resolved,
    args: [...args],
    windowsHide: true,
  };
}

/**
 * Spawns a CLI process safely across platforms without triggering Node DEP0190.
 */
export function spawnCli(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  const invocation = buildCliInvocation(
    command,
    args,
    options.env ?? process.env,
  );
  return spawn(invocation.file, invocation.args, {
    ...options,
    shell: false,
    ...(invocation.windowsHide ? { windowsHide: true } : {}),
    ...(invocation.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
  });
}

/**
 * Runs a CLI command with `execFile` safely across platforms without triggering
 * Node DEP0190.
 */
export function execCliFile(
  command: string,
  args: readonly string[],
  options: Omit<ExecFileOptionsWithStringEncoding, 'encoding'> = {},
): Promise<{ stdout: string; stderr: string }> {
  const invocation = buildCliInvocation(
    command,
    args,
    options.env ?? process.env,
  );
  return execFileAsync(invocation.file, invocation.args, {
    ...options,
    encoding: 'utf8',
    shell: false,
    ...(invocation.windowsHide ? { windowsHide: true } : {}),
    ...(invocation.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
  });
}

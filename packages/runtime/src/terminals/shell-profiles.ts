import { accessSync, constants, existsSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import type { TerminalShellProfile } from '@morse/protocol';

export interface ResolvedShell {
  command: string;
  args: string[];
  label: string;
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  if (!filePath || !existsSync(filePath)) {
    return false;
  }
  if (platform === 'win32') {
    return true;
  }
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure-JS PATH lookup so shell discovery never spawns `where.exe` or `which`
 * (avoiding any Windows console window flash and extra startup latency).
 */
function findInPath(
  executable: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (isAbsolute(executable)) {
    return isExecutableFile(executable, platform) ? executable : undefined;
  }
  const pathRaw = env['PATH'] ?? env['Path'] ?? '';
  const dirs = pathRaw.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, executable);
    if (isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }
  return undefined;
}

function shellLabelForCommand(command: string): string {
  const base = basename(command).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
  switch (base) {
    case 'pwsh':
      return 'PowerShell';
    case 'powershell':
      return 'Windows PowerShell';
    case 'cmd':
      return 'Command Prompt';
    case 'wsl':
      return 'WSL';
    case 'zsh':
      return 'zsh';
    case 'bash':
      return 'bash';
    case 'fish':
      return 'fish';
    case 'sh':
      return 'sh';
    default:
      return basename(command) || 'Shell';
  }
}

/**
 * Detects available interactive shells on the current OS without spawning any
 * subprocesses.
 */
export function detectShellProfiles(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): TerminalShellProfile[] {
  const profiles: TerminalShellProfile[] = [];
  const seenCommands = new Set<string>();

  const pushProfile = (profile: TerminalShellProfile) => {
    const key =
      platform === 'win32'
        ? profile.command.toLowerCase()
        : profile.command;
    if (seenCommands.has(key)) return;
    seenCommands.add(key);
    profiles.push(profile);
  };

  if (platform === 'win32') {
    const systemRoot = env['SystemRoot'] || 'C:\\Windows';
    const programFiles = env['ProgramFiles'] || 'C:\\Program Files';
    const programFilesX86 =
      env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    const pwsh = findInPath('pwsh.exe', env, platform);
    if (pwsh) {
      pushProfile({
        id: 'pwsh',
        label: 'PowerShell',
        command: pwsh,
        args: ['-NoLogo'],
      });
    }

    const winPsCandidates = [
      join(
        systemRoot,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
      findInPath('powershell.exe', env, platform),
    ];
    const winPs = winPsCandidates.find(
      (candidate): candidate is string =>
        Boolean(candidate) && isExecutableFile(candidate!, platform),
    );
    if (winPs) {
      pushProfile({
        id: 'powershell',
        label: 'Windows PowerShell',
        command: winPs,
        args: ['-NoLogo'],
      });
    }

    const cmdExe =
      env['ComSpec'] ||
      env['COMSPEC'] ||
      join(systemRoot, 'System32', 'cmd.exe');
    if (isExecutableFile(cmdExe, platform)) {
      pushProfile({
        id: 'cmd',
        label: 'Command Prompt',
        command: cmdExe,
      });
    }

    const gitBashCandidates = [
      join(programFiles, 'Git', 'bin', 'bash.exe'),
      join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
      join(programFilesX86, 'Git', 'bin', 'bash.exe'),
      findInPath('bash.exe', env, platform),
    ];
    const gitBash = gitBashCandidates.find(
      (candidate): candidate is string =>
        Boolean(candidate) && isExecutableFile(candidate!, platform),
    );
    if (gitBash) {
      pushProfile({
        id: 'git-bash',
        label: 'Git Bash',
        command: gitBash,
        args: ['--login'],
      });
    }

    const wsl = findInPath('wsl.exe', env, platform);
    if (wsl) {
      pushProfile({
        id: 'wsl',
        label: 'WSL',
        command: wsl,
      });
    }

    if (profiles.length === 0) {
      pushProfile({
        id: 'powershell',
        label: 'Windows PowerShell',
        command: 'powershell.exe',
        args: ['-NoLogo'],
      });
    }

    profiles[0] = { ...profiles[0]!, isDefault: true };
    return profiles;
  }

  const loginArgs = platform === 'darwin' ? ['-l'] : undefined;
  const configured = env['SHELL']?.trim();
  if (configured && isExecutableFile(configured, platform)) {
    const base = basename(configured);
    pushProfile({
      id: base,
      label: shellLabelForCommand(configured),
      command: configured,
      ...(loginArgs && base !== 'sh' ? { args: loginArgs } : {}),
      isDefault: true,
    });
  }

  const posixCandidates: Array<{ id: string; paths: string[]; login?: boolean }> = [
    { id: 'zsh', paths: ['/bin/zsh', '/usr/bin/zsh', '/opt/homebrew/bin/zsh'], login: true },
    { id: 'bash', paths: ['/bin/bash', '/usr/bin/bash', '/opt/homebrew/bin/bash'], login: true },
    { id: 'fish', paths: ['/usr/bin/fish', '/opt/homebrew/bin/fish', '/usr/local/bin/fish'], login: true },
    { id: 'sh', paths: ['/bin/sh'] },
  ];

  const seenIds = new Set(profiles.map((p) => p.id));
  for (const candidate of posixCandidates) {
    if (seenIds.has(candidate.id)) continue;
    const found =
      candidate.paths.find((p) => isExecutableFile(p, platform)) ??
      findInPath(candidate.id, env, platform);
    if (found) {
      seenIds.add(candidate.id);
      pushProfile({
        id: candidate.id,
        label: shellLabelForCommand(found),
        command: found,
        ...(loginArgs && candidate.login ? { args: loginArgs } : {}),
      });
    }
  }

  if (profiles.length === 0) {
    pushProfile({
      id: 'sh',
      label: 'sh',
      command: '/bin/sh',
      isDefault: true,
    });
  } else if (!profiles.some((p) => p.isDefault)) {
    profiles[0] = { ...profiles[0]!, isDefault: true };
  }

  return profiles;
}

export function resolveShellSelection(
  requestedShell?: string,
  requestedArgs?: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedShell {
  const profiles = detectShellProfiles(env, platform);
  const trimmed = requestedShell?.trim();

  if (trimmed) {
    const matchedProfile = profiles.find(
      (profile) =>
        profile.id.toLowerCase() === trimmed.toLowerCase() ||
        profile.command.toLowerCase() === trimmed.toLowerCase() ||
        profile.label.toLowerCase() === trimmed.toLowerCase(),
    );
    if (matchedProfile) {
      return {
        command: matchedProfile.command,
        args: requestedArgs ? [...requestedArgs] : [...(matchedProfile.args ?? [])],
        label: matchedProfile.label,
      };
    }
    return {
      command: trimmed,
      args: requestedArgs ? [...requestedArgs] : [],
      label: shellLabelForCommand(trimmed),
    };
  }

  const fallback = profiles.find((p) => p.isDefault) ?? profiles[0]!;
  return {
    command: fallback.command,
    args: requestedArgs ? [...requestedArgs] : [...(fallback.args ?? [])],
    label: fallback.label,
  };
}

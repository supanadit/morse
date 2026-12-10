import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

export interface CliProbeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  extraDirs?: readonly string[];
  includeCommonDirs?: boolean;
}

const DEFAULT_COMMON_DIRS = [
  '.local/bin',
  '.opencode/bin',
  '.pi/agent/bin',
] as const;

const DEFAULT_WINDOWS_PATHEXT = '.EXE;.CMD;.BAT;.COM';

/**
 * Resolves CLI command names or explicit paths to executable files on disk.
 *
 * Search directories and platform settings are precomputed once in the
 * constructor so repeated `resolve()` calls avoid re-parsing `PATH` and `PATHEXT`.
 */
export class CliProbe {
  private readonly isWindows: boolean;
  private readonly path: typeof posix | typeof win32;
  private readonly searchDirs: readonly string[];
  private readonly windowsExtensions: readonly string[];

  constructor(options: CliProbeOptions = {}) {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const isWindows = platform === 'win32';

    this.isWindows = isWindows;

    if (isWindows) {
      this.path = win32;
      this.windowsExtensions = CliProbe.parseWindowsExtensions(env);
    } else {
      this.path = posix;
      this.windowsExtensions = [];
    }

    this.searchDirs = CliProbe.buildSearchDirs(
      options,
      isWindows,
      env,
      this.path,
    );
  }

  /**
   * Resolves a command name (searched across configured directories) or an
   * explicit file path to an executable on disk, or `undefined` if not found.
   */
  async resolve(command: string): Promise<string | undefined> {
    if (!command) {
      return undefined;
    }

    if (this.isExplicitPath(command)) {
      if (await this.isExecutable(command)) {
        return command;
      }
      return undefined;
    }

    return this.findInSearchDirs(command);
  }

  private isExplicitPath(command: string): boolean {
    return (
      command.includes('/') ||
      command.includes('\\') ||
      this.path.isAbsolute(command)
    );
  }

  private async findInSearchDirs(command: string): Promise<string | undefined> {
    const candidates = this.getCandidateNames(command);

    // Check sequentially to preserve PATH precedence and short-circuit on the first match.
    for (const dir of this.searchDirs) {
      for (const name of candidates) {
        const candidatePath = this.path.join(dir, name);
        if (await this.isExecutable(candidatePath)) {
          return candidatePath;
        }
      }
    }

    return undefined;
  }

  private getCandidateNames(command: string): readonly string[] {
    if (!this.isWindows || this.path.extname(command)) {
      return [command];
    }

    return this.windowsExtensions.map((ext) => `${command}${ext}`);
  }

  private async isExecutable(filePath: string): Promise<boolean> {
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        return false;
      }

      // On Windows, a successful stat() already guarantees existence (F_OK).
      if (this.isWindows) {
        return true;
      }

      await access(filePath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  private static buildSearchDirs(
    options: CliProbeOptions,
    isWindows: boolean,
    env: NodeJS.ProcessEnv,
    pathImpl: typeof posix | typeof win32,
  ): string[] {
    const rawPath = CliProbe.readPathEnv(env, isWindows);
    const dirs = new Set<string>();

    for (const dir of rawPath.split(pathImpl.delimiter)) {
      if (dir) {
        dirs.add(dir);
      }
    }

    if (options.extraDirs) {
      for (const dir of options.extraDirs) {
        if (dir) {
          dirs.add(dir);
        }
      }
    }

    const includeCommonDirs = options.includeCommonDirs ?? true;
    if (includeCommonDirs) {
      const home = env.HOME ?? env.USERPROFILE ?? homedir();
      for (const relativeDir of DEFAULT_COMMON_DIRS) {
        dirs.add(pathImpl.join(home, relativeDir));
      }
    }

    return [...dirs];
  }

  private static readPathEnv(
    env: NodeJS.ProcessEnv,
    isWindows: boolean,
  ): string {
    if (isWindows) {
      return env.Path ?? env.PATH ?? '';
    }
    return env.PATH ?? '';
  }

  private static parseWindowsExtensions(env: NodeJS.ProcessEnv): string[] {
    const raw = env.PATHEXT ?? DEFAULT_WINDOWS_PATHEXT;
    return raw.split(';').filter((ext) => ext.length > 0);
  }
}

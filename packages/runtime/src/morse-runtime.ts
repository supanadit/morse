import type { EngineRegistry, SessionStore } from '@morse/core';
import type { CliEngineDiscoveryBatch } from '@morse/engines';
import type { DirectoryListing } from '@morse/protocol';
import {
  InvalidDirectoryPathError,
  UnreadableDirectoryError,
  browseDirectory,
} from './workspace/directory-browser.js';
import { EnginesRuntime } from './engines/engines-runtime.js';
import {
  BadRequestError,
  NotFoundError,
  type RuntimeLogger,
} from './errors.js';
import { SessionsRuntime } from './sessions/sessions-runtime.js';

export interface MorseRuntimeOptions {
  registry?: EngineRegistry;
  discovery?: CliEngineDiscoveryBatch;
  store?: SessionStore;
  queuesFile?: string;
  logger?: RuntimeLogger;
  defaultCwd?: () => string;
  workspaceRoots?: () => readonly string[];
  engineEnv?: () => NodeJS.ProcessEnv | undefined;
}

export class MorseRuntime {
  readonly engines: EnginesRuntime;
  readonly sessions: SessionsRuntime;
  private readonly defaultCwd: () => string;
  private readonly workspaceRoots: () => readonly string[];

  constructor(options?: MorseRuntimeOptions) {
    this.defaultCwd = options?.defaultCwd ?? (() => process.cwd());
    this.workspaceRoots = options?.workspaceRoots ?? (() => []);
    this.engines = new EnginesRuntime({
      registry: options?.registry,
      discovery: options?.discovery,
      defaultCwd: this.defaultCwd,
      engineEnv: options?.engineEnv,
    });
    this.sessions = new SessionsRuntime(this.engines, {
      store: options?.store,
      queuesFile: options?.queuesFile,
      logger: options?.logger,
      defaultCwd: this.defaultCwd,
    });
  }

  init(): void {
    this.sessions.init();
  }

  async browseDirectories(path?: string): Promise<DirectoryListing> {
    try {
      return await browseDirectory(path, {
        defaultPath: this.defaultCwd(),
        roots: this.workspaceRoots(),
      });
    } catch (error) {
      if (error instanceof InvalidDirectoryPathError) {
        throw new BadRequestError(error.message);
      }
      if (error instanceof UnreadableDirectoryError) {
        throw new NotFoundError(error.message);
      }
      throw error;
    }
  }

  async dispose(): Promise<void> {
    await this.sessions.dispose();
    await this.engines.dispose();
  }
}

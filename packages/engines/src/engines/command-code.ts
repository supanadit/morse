import {
  EngineCLI,
  type EngineCapabilities,
  type EngineEvent,
  type EngineInteractionHandler,
  type EngineSession,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { AcpEngine, type AcpEngineOptions } from '../acp/acp-engine.js';

const COMMAND_CODE_CAPABILITIES: EngineCapabilities = {
  streaming: true,
  modes: true,
  models: true,
  resume: true,
  messageEdit: false,
  messageFork: false,
  multiPhase: true,
  tui: true,
  promptMedia: { image: true, audio: false, video: false },
};

class CommandCodeWorker extends AcpEngine {
  readonly id = 'command-code';
  readonly name = 'Command Code';
  readonly transport = 'acp';
  readonly command = 'command-code';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_COMMAND_CODE'];
  protected override readonly authMethodId = 'command-code-cli';
  override readonly capabilities: EngineCapabilities = COMMAND_CODE_CAPABILITIES;
}

export class EngineCommandCode extends EngineCLI {
  readonly id = 'command-code';
  readonly name = 'Command Code';
  readonly transport = 'acp';
  readonly command = 'command-code';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_COMMAND_CODE'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = COMMAND_CODE_CAPABILITIES;

  private readonly workers = new Map<string, CommandCodeWorker>();
  private readonly starting = new Map<string, Promise<CommandCodeWorker>>();
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private interactionHandler?: EngineInteractionHandler;

  constructor(private readonly options: AcpEngineOptions = {}) {
    super();
  }

  override setInteractionHandler(
    handler: EngineInteractionHandler | undefined,
  ): void {
    this.interactionHandler = handler;
    for (const worker of this.workers.values()) {
      worker.setInteractionHandler(handler);
    }
  }

  override async start(): Promise<void> {}

  override async stop(): Promise<void> {
    const workers = [...this.workers.values()];
    this.workers.clear();
    this.starting.clear();
    await Promise.all(workers.map((worker) => worker.stop()));
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const worker = await this.workerForCwd(options.cwd);
    return worker.createSession(options);
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const worker = await this.workerForCwd(cwd);
    return worker.loadSession(sessionId, cwd);
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    const worker = await this.workerForCwd('');
    return worker.listSessions(options);
  }

  override onEvent(handler: (event: EngineEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  override getTuiActions(): EngineTuiAction[] {
    const command = this.options.executablePath ?? this.command;
    return [
      {
        id: 'usage',
        label: 'Command Code usage',
        description: 'Open /usage inside Command Code TUI',
        slashCommand: 'usage',
        command,
        initialInput: '/usage\r',
        initialInputDelayMs: 1200,
      },
      {
        id: 'wrapped',
        label: 'Command Code wrapped',
        description: 'Open /wrapped inside Command Code TUI',
        slashCommand: 'wrapped',
        command,
        initialInput: '/wrapped\r',
        initialInputDelayMs: 1200,
      },
      {
        id: 'status',
        label: 'Command Code status',
        description: 'Show Command Code authentication status',
        slashCommand: 'status',
        command,
        args: ['status'],
      },
      {
        id: 'interactive',
        label: 'Command Code TUI',
        description: 'Open interactive Command Code CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to Command Code',
        description: 'Run interactive login flow in terminal',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
    ];
  }

  private async workerForCwd(cwd: string): Promise<CommandCodeWorker> {
    const key = canonicalCwdKey(cwd);
    const existing = this.workers.get(key);
    if (existing) {
      return existing;
    }

    let starting = this.starting.get(key);
    if (!starting) {
      const worker = new CommandCodeWorker(this.options);
      worker.setInteractionHandler(this.interactionHandler);
      worker.onEvent((event) => {
        for (const listener of [...this.listeners]) {
          listener(event);
        }
      });
      starting = worker
        .start()
        .then(() => {
          this.workers.set(key, worker);
          return worker;
        })
        .catch(async (error: unknown) => {
          await worker.stop().catch(() => {});
          throw error;
        })
        .finally(() => {
          this.starting.delete(key);
        });
      this.starting.set(key, starting);
    }

    return starting;
  }
}

function canonicalCwdKey(cwd: string | undefined): string {
  if (!cwd) return '';
  let value = cwd.trim();
  if (!value) return '';
  value = value.replace(/^\/+([a-zA-Z]:(?:[\\/]|$))/, '$1');
  value = value.replace(/\\/g, '/');
  if (value.length > 1) {
    value = value.replace(/\/+$/, '');
  }
  return /^[a-zA-Z]:/.test(value) ? value.toLowerCase() : value;
}

import { Engine, type EngineCapabilities, type EngineEvent } from './engine.js';
import type {
  EngineSession,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from './session.js';

/**
 * Base class for CLI-backed engines.
 */
export abstract class EngineCLI extends Engine {
  readonly knownDirectories: string[] = [];

  readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: false,
    resume: false,
    messageEdit: false,
    messageFork: false,
    multiPhase: false,
  };

  async start(): Promise<void> {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }

  async stop(): Promise<void> {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }

  async createSession(_options: EngineSessionOptions): Promise<EngineSession> {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }

  async loadSession(_sessionId: string, _cwd: string): Promise<EngineSession> {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }

  async listSessions(
    _options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }

  onEvent(_handler: (event: EngineEvent) => void): () => void {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }
}

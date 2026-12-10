import {
  Engine,
  type EngineCapabilities,
  type EngineEvent,
  type EngineSessionOptions,
} from './engine.js';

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

  async createSession(_options: EngineSessionOptions): Promise<string> {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }

  async sendPrompt(_sessionId: string, _prompt: string): Promise<void> {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }

  async abort(_sessionId: string): Promise<void> {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }

  onEvent(_handler: (event: EngineEvent) => void): () => void {
    throw new Error(`${this.name} engine runtime is not implemented yet.`);
  }
}

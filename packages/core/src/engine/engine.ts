export interface EngineCapabilities {
  streaming: boolean;
  modes: boolean;
  models: boolean;
  resume: boolean;
}

export interface EngineSessionOptions {
  cwd: string;
  sessionId?: string;
}

export interface EngineEvent {
  type: string;
  sessionId: string;
  payload?: unknown;
}

export abstract class Engine {
  abstract readonly id: string;
  abstract readonly capabilities: EngineCapabilities;

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract createSession(options: EngineSessionOptions): Promise<string>;
  abstract sendPrompt(sessionId: string, prompt: string): Promise<void>;
  abstract abort(sessionId: string): Promise<void>;
  abstract onEvent(handler: (event: EngineEvent) => void): () => void;
}

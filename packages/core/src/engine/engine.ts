import type {
  PromptMediaCapabilities,
  SessionMessage,
  SessionUsage,
} from '@morse/protocol';
import type { EngineDescriptor } from './discovery.js';
import type {
  EngineSession,
  EngineSessionForkOptions,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from './session.js';

export interface EngineCapabilities {
  streaming: boolean;
  modes: boolean;
  models: boolean;
  resume: boolean;
  messageEdit: boolean;
  messageFork: boolean;
  multiPhase: boolean;
  promptMedia?: PromptMediaCapabilities;
}

export interface EngineEvent {
  type: string;
  sessionId: string;
  payload?: unknown;
}

export interface EngineSessionHistory {
  messages: SessionMessage[];
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: Partial<SessionUsage>;
  streaming?: boolean;
}

export interface EngineReadHistoryOptions {
  file?: string;
  cwd?: string;
}

export abstract class Engine implements EngineDescriptor {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract readonly transport: string;
  abstract readonly command: string;
  readonly args?: string[];
  readonly envs?: string[];
  abstract readonly capabilities: EngineCapabilities;

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract createSession(options: EngineSessionOptions): Promise<EngineSession>;
  abstract loadSession(sessionId: string, cwd: string): Promise<EngineSession>;
  abstract listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]>;
  abstract onEvent(handler: (event: EngineEvent) => void): () => void;

  forkSession?(
    sessionId: string,
    cwd: string,
    options?: EngineSessionForkOptions,
  ): Promise<EngineSession>;

  revertSession?(
    sessionId: string,
    messageId: string,
    cwd: string,
  ): Promise<void>;

  deleteSession?(sessionId: string): Promise<void>;

  /**
   * Optional fast-path for reading persisted session history without starting
   * the engine process or replaying over ACP. Returns `undefined` when local
   * history is unavailable so hosts can fall back to `loadSession(...)`.
   */
  readHistory?(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined>;
}

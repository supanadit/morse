import type { SlashCommandOption } from '@morse/protocol';
import type { Engine, EngineEvent } from './engine.js';

export interface EngineSessionOptions {
  cwd: string;
  sessionId?: string;
  additionalDirectories?: string[];
}

export interface EngineSessionSummary {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
  parentSessionId?: string;
  subagent?: boolean;
  origin?: 'fork' | 'edit' | 'subagent';
}

export interface EngineSessionListOptions {
  cwd?: string;
}

export interface EngineSessionForkOptions {
  messageId?: string;
}

export interface EngineModelOption {
  id: string;
  name: string;
  provider?: string;
  description?: string;
  contextWindow?: number;
  outputLimit?: number;
  capabilities?: string[];
}

export interface EnginePromptImage {
  mimeType: string;
  data: string;
}

export interface EnginePromptMedia {
  kind: 'image' | 'audio' | 'video';
  mimeType: string;
  data: string;
  name?: string;
}

export interface EnginePromptMention {
  /** Workspace-relative POSIX path (e.g. `src/index.ts` or `packages/core`). */
  path: string;
  /** Resolved absolute filesystem path inside the session's workspace. */
  absolutePath: string;
  /** Whether the resolved workspace path is a file or directory. */
  kind: 'file' | 'dir';
  /** Optional 1-based inclusive start line (`@path:start-end`). */
  startLine?: number;
  /** Optional 1-based inclusive end line (`@path:start-end`). */
  endLine?: number;
  /** Optional MIME type for file mentions. */
  mimeType?: string;
}

export interface EnginePromptOptions {
  images?: readonly EnginePromptImage[];
  media?: readonly EnginePromptMedia[];
  mentions?: readonly EnginePromptMention[];
}

/**
 * Represents an active conversation session bound to an {@link Engine}.
 */
export abstract class EngineSession {
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  readonly models: EngineModelOption[] = [];
  readonly modes: EngineModelOption[] = [];
  readonly thinkingLevels: EngineModelOption[] = [];
  readonly commands: SlashCommandOption[] = [];
  readonly replayEvents: EngineEvent[] = [];
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;

  constructor(
    readonly id: string,
    readonly cwd: string,
    readonly engine: Engine,
  ) {}

  abstract prompt(text: string, options?: EnginePromptOptions): Promise<void>;
  abstract abort(): Promise<void>;
  abstract close(): Promise<void>;

  setModel?(modelId: string): Promise<void>;
  setMode?(modeId: string): Promise<void>;
  setThinkingLevel?(level: string): Promise<void>;

  onEvent(handler: (event: EngineEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  protected emit(event: EngineEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  protected clearListeners(): void {
    this.listeners.clear();
  }
}

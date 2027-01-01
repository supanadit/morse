import type {
  SlashCommandOption,
  StopSessionResponse,
} from '@morse/protocol';
import { ListenerSet } from '../events.js';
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

export interface EngineAbortOptions {
  /** Skip cooperative cancel and immediately terminate an isolated worker process. */
  force?: boolean;
}

/**
 * Represents an active conversation session bound to an {@link Engine}.
 */
export abstract class EngineSession {
  private readonly listeners = new ListenerSet<EngineEvent>();
  readonly models: EngineModelOption[] = [];
  readonly modes: EngineModelOption[] = [];
  readonly thinkingLevels: EngineModelOption[] = [];
  readonly commands: SlashCommandOption[] = [];
  readonly replayEvents: EngineEvent[] = [];
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;

  /**
   * True when this session owns an isolated subprocess so force-terminating it
   * will not affect sibling sessions.
   */
  readonly isolatedProcess?: boolean;

  constructor(
    readonly id: string,
    readonly cwd: string,
    readonly engine: Engine,
  ) {}

  abstract prompt(text: string, options?: EnginePromptOptions): Promise<void>;
  abstract abort(): Promise<void>;
  abstract close(): Promise<void>;

  /**
   * Optional event-driven stop hook returning an explicit confirmation of the
   * stop outcome. Hosts fall back to cooperative `abort()` when absent.
   */
  stop?(options?: EngineAbortOptions): Promise<StopSessionResponse>;

  setModel?(modelId: string): Promise<void>;
  setMode?(modeId: string): Promise<void>;
  setThinkingLevel?(level: string): Promise<void>;

  onEvent(handler: (event: EngineEvent) => void): () => void {
    return this.listeners.add(handler);
  }

  protected emit(event: EngineEvent): void {
    this.listeners.emit(event);
  }

  protected clearListeners(): void {
    this.listeners.clear();
  }
}

export interface EnginePreferences {
  modelId?: string;
  modeId?: string;
  thinkingLevel?: string;
}

/**
 * How a preference the engine does not support is treated.
 * - `strict`: the user asked for it, so reject with a typed error.
 * - `best-effort`: carry-over from another session/engine, keep the default.
 */
export type EnginePreferenceMode = 'strict' | 'best-effort';

/**
 * Applies model/mode/thinking selections to a freshly created engine session,
 * skipping values the session already uses and options the engine does not
 * advertise.
 */
export async function applyEnginePreferences(
  session: EngineSession,
  preferences: EnginePreferences,
  mode: EnginePreferenceMode,
): Promise<void> {
  const strict = mode === 'strict';
  // Best-effort carries on after a refusal: a rejected model must not suppress
  // an independently valid mode/thinking selection.
  const apply = async (run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      if (strict) throw error;
    }
  };

  const { modelId, modeId, thinkingLevel } = preferences;
  if (
    modelId &&
    modelId !== 'default' &&
    modelId !== session.currentModelId &&
    session.setModel &&
    (session.models.length === 0 ||
      session.models.some((model) => model.id === modelId))
  ) {
    await apply(() => session.setModel!(modelId));
  }
  if (
    modeId &&
    modeId !== session.currentModeId &&
    session.setMode &&
    session.modes.some((option) => option.id === modeId)
  ) {
    await apply(() => session.setMode!(modeId));
  }
  if (
    thinkingLevel &&
    thinkingLevel !== session.currentThinkingLevel &&
    session.setThinkingLevel &&
    session.thinkingLevels.some((option) => option.id === thinkingLevel)
  ) {
    await apply(() => session.setThinkingLevel!(thinkingLevel));
  }
}

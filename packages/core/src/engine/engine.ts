import type {
  ElicitationField,
  EngineQuota,
  EngineTuiAction,
  InteractionKind,
  PermissionOption,
  PromptMediaCapabilities,
  ResolveInteractionRequest,
  SessionBackgroundTask,
  SessionMessage,
  SessionUsage,
  StopBackgroundTaskResponse,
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
  quota?: boolean;
  tui?: boolean;
  /** True when the engine implements a native non-ACP `compactSession(...)` hook. */
  nativeCompact?: boolean;
  /** True when the engine may push unsolicited live session updates outside a Morse prompt turn. */
  unsolicitedUpdates?: boolean;
  promptMedia?: PromptMediaCapabilities;
}

export interface EngineCompactOptions {
  instructions?: string;
  file?: string;
  modelId?: string;
}

export interface EngineCompactResult {
  summary?: string;
  tokensBefore?: number;
}

export interface EngineEvent {
  type: string;
  sessionId: string;
  payload?: unknown;
}

export interface EngineInteractionRequest {
  sessionId?: string;
  kind: InteractionKind;
  title: string;
  description?: string;
  toolCallId?: string;
  toolTitle?: string;
  toolKind?: string;
  rawInput?: unknown;
  options?: PermissionOption[];
  fields?: ElicitationField[];
}

export type EngineInteractionHandler = (
  request: EngineInteractionRequest,
) => Promise<ResolveInteractionRequest>;

export interface EngineSessionHistory {
  messages: SessionMessage[];
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: Partial<SessionUsage>;
  streaming?: boolean;
  /** True when background workers or child subagents are active while the main turn is idle. */
  backgroundActive?: boolean;
  /** Number of currently running child subagent sessions or background workers, when known. */
  activeSubagents?: number;
  /** Tracked background processes, timers, workflows, and subagents for this session. */
  backgroundTasks?: SessionBackgroundTask[];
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
  readonly knownDirectories?: string[];
  abstract readonly capabilities: EngineCapabilities;

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract createSession(options: EngineSessionOptions): Promise<EngineSession>;
  abstract loadSession(sessionId: string, cwd: string): Promise<EngineSession>;
  abstract listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]>;
  abstract onEvent(handler: (event: EngineEvent) => void): () => void;

  /**
   * Optional handler for interactive server-to-client requests (such as ACP
   * `session/request_permission` or `elicitation/create`). When unset, engines
   * fall back to their default non-interactive behavior.
   */
  setInteractionHandler?(handler: EngineInteractionHandler | undefined): void;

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

  /**
   * Optional engine-native non-ACP compaction fallback (e.g. `pi --mode rpc`,
   * `opencode api POST /api/session/:id/summarize`, or headless CLI `/compact`).
   * Called when ACP does not expose or fails `/compact`.
   */
  compactSession?(
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult | void>;

  /**
   * Optional hook that resolves the latest persisted compaction summary and
   * before-token count when the transport's compaction command only returns
   * status feedback (e.g. Hermes `/compress`).
   */
  readCompactionSummary?(
    sessionId: string,
    replyText?: string,
  ): Promise<EngineCompactResult | undefined>;

  deleteSession?(sessionId: string): Promise<void>;

  /**
   * Optional fast-path for listing persisted sessions directly from the
   * engine's local storage without starting the engine process or calling ACP.
   * Returns `undefined` when local session listing is unavailable so hosts can
   * fall back to `start()` + `listSessions(...)`.
   */
  listNativeSessions?(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[] | undefined>;

  /**
   * Optional fast-path for reading persisted session history without starting
   * the engine process or replaying over ACP. Returns `undefined` when local
   * history is unavailable so hosts can fall back to `loadSession(...)`.
   */
  readHistory?(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined>;

  /**
   * Optional real-time query against the engine's own live process/task
   * registry or RPC API (never parsed from session transcripts). Returning
   * `undefined` signals that the engine exposes no live background-task API.
   */
  listBackgroundTasks?(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<SessionBackgroundTask[] | undefined>;

  /**
   * Optional event-driven watcher (e.g. `fs.watch` on an engine's atomic
   * runtime process registry) that invokes `onChange` immediately when active
   * background tasks change, avoiding periodic polling.
   */
  watchBackgroundTasks?(sessionId: string, onChange: () => void): () => void;

  /**
   * Optional native stop call against the engine's own live process/task API.
   * Returns `undefined` when the engine exposes no native stop handle.
   */
  stopBackgroundTask?(
    sessionId: string,
    taskId: string,
    options?: { force?: boolean; cwd?: string },
  ): Promise<StopBackgroundTaskResponse | undefined>;

  /**
   * Optional account quota lookup (e.g. Antigravity's `agy usage --json`).
   * Returns `undefined` when unavailable for this engine or environment.
   */
  getQuota?(): Promise<EngineQuota | undefined>;

  /**
   * Optional allowlisted interactive TUI actions (e.g. `/usage`, `/login`,
   * full CLI TUI) that hosts can launch in a reusable PTY modal or integrated
   * terminal without requiring engine-specific UI.
   */
  getTuiActions?(): EngineTuiAction[];
}

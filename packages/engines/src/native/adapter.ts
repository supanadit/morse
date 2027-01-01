import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineModelOption,
  EngineReadHistoryOptions,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import type {
  EngineQuota,
  EngineTuiAction,
  SessionBackgroundTask,
  StopBackgroundTaskResponse,
} from '@morse/protocol';

/**
 * Normalized model metadata resolved from an engine's native config/catalog
 * (e.g. `~/.pi/agent/models.json`, `~/.config/opencode/opencode.json`, SQLite
 * catalog) when the active protocol omits limits or capabilities.
 */
export interface EngineModelMetadata {
  id?: string;
  provider?: string;
  name?: string;
  contextWindow?: number;
  outputLimit?: number;
  capabilities?: string[];
}

/**
 * Normalized parent/fork/subagent lineage for a persisted engine session.
 */
export interface EngineSessionLineage {
  parentSessionId: string;
  subagent?: boolean;
  origin: 'subagent' | 'fork';
}

/**
 * Well-known configuration and data directories for an engine on disk.
 */
export interface EngineConfigLocations {
  configDirs: readonly string[];
  dataDirs: readonly string[];
}

/**
 * Runtime execution context supplied by {@link BaseEngine} to native hooks.
 */
export interface EngineNativeContext {
  command: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Abstract base class for engine-native (non-ACP) capabilities: well-known
 * config/data directories, local session history and lineage, model catalog
 * metadata, quota lookup, and native compaction/revert hooks.
 *
 * Transport engines (`AcpEngine`, `RpcEngine`, `RestEngine`) compose an
 * {@link EngineNative} instance through {@link BaseEngine} so that missing
 * protocol features automatically fall back to or are enriched by the engine's
 * own local configuration and native interfaces under one normalized contract.
 */
export abstract class EngineNative {
  abstract readonly engineId: string;

  /**
   * Returns well-known config and data directories for this engine, honoring
   * platform/XDG/engine-specific environment variables when present.
   */
  resolveConfigDirs(env: NodeJS.ProcessEnv = process.env): EngineConfigLocations {
    void env;
    return { configDirs: [], dataDirs: [] };
  }

  /**
   * Resolves normalized limits and capabilities for a single model ID from the
   * engine's native config/catalog.
   */
  resolveModelMetadata?(
    modelId: string | undefined,
    env?: NodeJS.ProcessEnv,
  ): EngineModelMetadata | undefined;

  /**
   * Lists normalized models discovered from the engine's native config/catalog.
   * Used as a fallback tier when the active transport reports no models.
   */
  listModels?(env?: NodeJS.ProcessEnv): EngineModelOption[];

  /**
   * Lists persisted sessions from the engine's local storage. Used as the
   * zero-boot fast path during session reconcile and when a transport has no
   * global session listing API. Returning `undefined` signals that local
   * storage is unavailable and the caller should fall back to the transport.
   */
  listSessions?(
    options?: EngineSessionListOptions,
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionSummary[] | undefined>;

  /**
   * Fast-path local history reader returning a normalized
   * {@link EngineSessionHistory} without starting or replaying the transport.
   */
  readHistory?(
    sessionId: string,
    options?: EngineReadHistoryOptions,
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionHistory | undefined>;

  /**
   * Reads parent/fork/subagent session lineage from local storage so transport
   * session listings can be uniformly enriched.
   */
  readSessionLineage?(
    env?: NodeJS.ProcessEnv,
  ): Promise<ReadonlyMap<string, EngineSessionLineage>>;

  /**
   * Queries the engine's own real-time runtime registry or RPC API for
   * currently active background processes, timers, or subagents (never parsed
   * from session transcripts). Returning `undefined` signals that no native
   * real-time API is available.
   */
  listBackgroundTasks?(
    context: EngineNativeContext,
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<SessionBackgroundTask[] | undefined>;

  /**
   * Optional event-driven watcher invoked immediately when the engine's live
   * background-process registry changes (avoids periodic polling).
   */
  watchBackgroundTasks?(
    context: EngineNativeContext,
    sessionId: string,
    onChange: () => void,
  ): () => void;

  /**
   * Stops a running background task via the engine's own live runtime API.
   * Returning `undefined` signals that no native stop handle is available.
   */
  stopBackgroundTask?(
    context: EngineNativeContext,
    sessionId: string,
    taskId: string,
    options?: { force?: boolean; cwd?: string },
  ): Promise<StopBackgroundTaskResponse | undefined>;

  /**
   * Reads account quota/usage outside the transport protocol.
   */
  getQuota?(context: EngineNativeContext): Promise<EngineQuota | undefined>;

  /**
   * Performs native (non-ACP) session compaction via CLI, RPC, or REST API.
   */
  compactSession?(
    context: EngineNativeContext,
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult | void>;

  /**
   * Reads the latest persisted compaction summary from engine-native storage
   * when the transport's compaction command only reports status statistics
   * (e.g. Hermes `/compress`).
   */
  readCompactionSummary?(
    context: EngineNativeContext,
    sessionId: string,
    replyText?: string,
  ): Promise<EngineCompactResult | undefined>;

  /**
   * Performs native in-place message revert (e.g. OpenCode REST API).
   */
  revertSession?(
    context: EngineNativeContext,
    sessionId: string,
    messageId: string,
    cwd: string,
  ): Promise<void>;

  /**
   * Returns allowlisted interactive TUI actions (e.g. `/usage`, `/login`,
   * full CLI TUI) shared across every transport speaking to this engine.
   */
  getTuiActions?(context: EngineNativeContext): EngineTuiAction[];
}

/**
 * Resolves the underlying CLI command for native/TUI invocations, falling back
 * to `fallbackCommand` when `command` points to a bridge binary (e.g. `pi-acp`,
 * `codex-acp`, `claude-agent-acp`).
 */
export function resolveNativeCliCommand(
  command: string,
  bridgeNames: readonly string[],
  fallbackCommand: string,
): string {
  for (const bridge of bridgeNames) {
    const escaped = bridge.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[\\\\/])${escaped}(?:\\.(?:cmd|exe|bat))?$`, 'i').test(command)) {
      return fallbackCommand;
    }
  }
  return command;
}

/**
 * Resolves the user's home directory from `env` with `os.homedir()` fallback.
 */
export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['HOME']?.trim() || env['USERPROFILE']?.trim();
  return fromEnv || homedir();
}

/**
 * Resolves the XDG config root (`$XDG_CONFIG_HOME` or `~/.config`).
 */
export function resolveXdgConfigHome(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['XDG_CONFIG_HOME']?.trim();
  return custom || join(resolveHomeDir(env), '.config');
}

/**
 * Resolves the XDG data root (`$XDG_DATA_HOME` or `~/.local/share`).
 */
export function resolveXdgDataHome(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['XDG_DATA_HOME']?.trim();
  return custom || join(resolveHomeDir(env), '.local', 'share');
}

/**
 * Applies tiered model normalization:
 * 1. If the transport returned models, enriches each with native metadata
 *    (`provider`, `name`, `contextWindow`, `outputLimit`, `capabilities`).
 * 2. If the transport returned no models and `native.listModels` is available,
 *    falls back to the native catalog.
 */
export function enrichEngineModels(
  models: EngineModelOption[],
  native: EngineNative | undefined,
  env?: NodeJS.ProcessEnv,
): void {
  if (models.length === 0 && native?.listModels) {
    const fallback = native.listModels(env);
    if (fallback.length > 0) {
      models.push(...fallback.map((m) => ({ ...m })));
    }
  }

  for (const model of models) {
    const metadata = native?.resolveModelMetadata?.(model.id, env);
    if (metadata?.provider) model.provider = metadata.provider;
    if (metadata?.name) model.name = metadata.name;
    if (metadata?.contextWindow) model.contextWindow = metadata.contextWindow;
    if (metadata?.outputLimit) model.outputLimit = metadata.outputLimit;
    if (metadata?.capabilities?.length) {
      model.capabilities = metadata.capabilities;
    }
    if (!model.provider && model.id.includes('/')) {
      const slash = model.id.indexOf('/');
      model.provider = model.id.slice(0, slash);
    }
    if (model.provider && model.name.startsWith(`${model.provider}/`)) {
      model.name = model.name.slice(model.provider.length + 1);
    }
  }
}

/**
 * Overlays normalized parent/fork/subagent lineage onto session summaries.
 */
export function enrichEngineSessions(
  sessions: EngineSessionSummary[],
  lineage: ReadonlyMap<string, EngineSessionLineage>,
): EngineSessionSummary[] {
  if (lineage.size === 0) {
    return sessions;
  }
  return sessions.map((session) => {
    const info = lineage.get(session.sessionId);
    if (!info) {
      return session;
    }
    return {
      ...session,
      parentSessionId: info.parentSessionId,
      ...(info.subagent ? { subagent: true } : {}),
      origin: info.origin,
    };
  });
}

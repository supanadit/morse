import type {
  Engine,
  EngineInteractionHandler,
  EngineReadHistoryOptions,
  EngineRegistry,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import { CliEngineDiscoveryBatch, createDefaultEngines } from '@morse/engines';
import type {
  EngineInfo,
  EngineModelsResponse,
  EngineQuota,
  EngineTuiAction,
  SessionBackgroundTask,
  SlashCommandOption,
  StopBackgroundTaskResponse,
} from '@morse/protocol';
import {
  BadGatewayError,
  NotFoundError,
  UnauthorizedError,
} from '../errors.js';

const ENGINE_ID_ALIASES: Record<string, string> = {
  antigravity: 'agy',
  'claude-code': 'claude',
  'copilot-cli': 'copilot',
  'github-copilot': 'copilot',
  'hermes-agent': 'hermes',
  'hermes-acp': 'hermes',
  clawbot: 'openclaw',
};

export interface EnginesRuntimeOptions {
  registry?: EngineRegistry;
  discovery?: CliEngineDiscoveryBatch;
  defaultCwd?: () => string;
  engineEnv?: () => NodeJS.ProcessEnv | undefined;
}

export class EnginesRuntime {
  private readonly registry: EngineRegistry;
  private readonly discovery: CliEngineDiscoveryBatch;
  private readonly defaultCwd: () => string;
  private readonly running = new Map<string, Engine>();
  private readonly starting = new Map<string, Promise<Engine>>();
  private readonly modelCache = new Map<
    string,
    { value: EngineModelsResponse; cachedAt: number }
  >();
  private readonly commandCache = new Map<string, SlashCommandOption[]>();
  private readonly quotaCache = new Map<
    string,
    { value: EngineQuota; cachedAt: number }
  >();
  private readonly probingQuota = new Map<
    string,
    Promise<EngineQuota | undefined>
  >();
  private readonly probingModels = new Map<
    string,
    Promise<EngineModelsResponse>
  >();
  private discoveryCache?: { value: EngineInfo[]; cachedAt: number };
  private probingDiscovery?: Promise<EngineInfo[]>;
  private interactionHandler?: EngineInteractionHandler;
  private static readonly MODEL_CACHE_TTL_MS = 60_000;
  private static readonly QUOTA_CACHE_TTL_MS = 60_000;
  private static readonly DISCOVERY_CACHE_TTL_MS = 15_000;

  setInteractionHandler(handler: EngineInteractionHandler | undefined): void {
    this.interactionHandler = handler;
    for (const engine of this.running.values()) {
      engine.setInteractionHandler?.(handler);
    }
  }

  constructor(options?: EnginesRuntimeOptions) {
    this.registry =
      options?.registry ??
      createDefaultEngines(
        options?.engineEnv ? { env: options.engineEnv } : undefined,
      );
    this.discovery = options?.discovery ?? new CliEngineDiscoveryBatch();
    this.defaultCwd = options?.defaultCwd ?? (() => process.cwd());
  }

  /**
   * Engine availability. The probe walks every `PATH` directory per engine, so
   * results are cached briefly and concurrent callers share one sweep; pass
   * `refresh` to re-probe immediately (e.g. before a manual reconcile).
   */
  async listEngines(refresh = false): Promise<EngineInfo[]> {
    const cached = this.discoveryCache;
    if (
      !refresh &&
      cached &&
      Date.now() - cached.cachedAt < EnginesRuntime.DISCOVERY_CACHE_TTL_MS
    ) {
      return [...cached.value];
    }

    const inflight = this.probingDiscovery;
    if (inflight) {
      return inflight;
    }

    const task = (async () => {
      const discovered = await this.discovery.resolve();
      const engines = discovered.map((entry) => ({
        id: entry.engine.id,
        name: entry.engine.name,
        transport: entry.engine.transport,
        available: entry.available,
        ...(entry.executablePath
          ? { executablePath: entry.executablePath }
          : {}),
        ...(entry.error ? { error: entry.error } : {}),
        capabilities: { ...entry.engine.capabilities },
      }));
      this.discoveryCache = { value: engines, cachedAt: Date.now() };
      return [...engines];
    })().finally(() => {
      this.probingDiscovery = undefined;
    });

    this.probingDiscovery = task;
    return task;
  }

  async getOrStartEngine(engineId: string): Promise<Engine> {
    const resolvedId = ENGINE_ID_ALIASES[engineId] ?? engineId;
    const existing = this.running.get(resolvedId);
    if (existing) {
      return existing;
    }

    const inflight = this.starting.get(resolvedId);
    if (inflight) {
      return inflight;
    }

    if (!this.registry.has(resolvedId)) {
      throw new NotFoundError(`Unknown engine: ${engineId}`);
    }

    const task = (async () => {
      try {
        const engine = this.registry.create(resolvedId);
        if (this.interactionHandler) {
          engine.setInteractionHandler?.(this.interactionHandler);
        }
        await engine.start();
        this.running.set(resolvedId, engine);
        return engine;
      } catch (error: unknown) {
        throw mapEngineError(error);
      }
    })().finally(() => {
      this.starting.delete(resolvedId);
    });

    this.starting.set(resolvedId, task);
    return task;
  }

  async getEngineModels(
    engineId: string,
    refresh = false,
  ): Promise<EngineModelsResponse> {
    const resolvedId = ENGINE_ID_ALIASES[engineId] ?? engineId;
    if (!refresh) {
      const cached = this.modelCache.get(resolvedId);
      if (
        cached &&
        Date.now() - cached.cachedAt < EnginesRuntime.MODEL_CACHE_TTL_MS
      ) {
        return cached.value;
      }
    }

    const inflight = this.probingModels.get(resolvedId);
    if (inflight) {
      return inflight;
    }

    const task = (async () => {
      try {
        const engine = await this.getOrStartEngine(resolvedId);
        const probeSession = await engine.createSession({
          cwd: this.defaultCwd(),
        });
        await waitForProbeCommands(probeSession);
        const commands = [...probeSession.commands];
        if (commands.length > 0) {
          this.commandCache.set(resolvedId, commands);
        }
        const response: EngineModelsResponse = {
          models: [...probeSession.models],
          currentModelId: probeSession.currentModelId,
          modes: [...probeSession.modes],
          currentModeId: probeSession.currentModeId,
          thinkingLevels: [...probeSession.thinkingLevels],
          currentThinkingLevel: probeSession.currentThinkingLevel,
          commands,
        };

        try {
          if (engine.deleteSession) {
            await engine.deleteSession(probeSession.id);
          }
        } catch {
          // Ignore delete errors on probe session
        }
        try {
          await probeSession.close();
        } catch {
          // Ignore close errors on probe session
        }

        if (response.models.length > 0 || (response.modes?.length ?? 0) > 0) {
          this.modelCache.set(resolvedId, {
            value: response,
            cachedAt: Date.now(),
          });
        }
        return response;
      } catch (error: unknown) {
        throw mapEngineError(error);
      }
    })().finally(() => {
      this.probingModels.delete(resolvedId);
    });

    this.probingModels.set(resolvedId, task);
    return task;
  }

  getCachedCommands(engineId: string): SlashCommandOption[] | undefined {
    const resolvedId = ENGINE_ID_ALIASES[engineId] ?? engineId;
    const cached = this.commandCache.get(resolvedId);
    return cached ? [...cached] : undefined;
  }

  cacheEngineCommands(
    engineId: string,
    commands: readonly SlashCommandOption[],
  ): void {
    if (commands.length === 0) return;
    const resolvedId = ENGINE_ID_ALIASES[engineId] ?? engineId;
    this.commandCache.set(resolvedId, [...commands]);
  }

  private resolveEngineCandidate(engineId: string): Engine | undefined {
    const resolvedId = ENGINE_ID_ALIASES[engineId] ?? engineId;
    return (
      this.running.get(resolvedId) ??
      (this.registry.has(resolvedId)
        ? this.registry.create(resolvedId)
        : undefined)
    );
  }

  async getEngineQuota(
    engineId: string,
    refresh = false,
  ): Promise<EngineQuota | undefined> {
    const resolvedId = ENGINE_ID_ALIASES[engineId] ?? engineId;
    if (!refresh) {
      const cached = this.quotaCache.get(resolvedId);
      if (
        cached &&
        Date.now() - cached.cachedAt < EnginesRuntime.QUOTA_CACHE_TTL_MS
      ) {
        return cached.value;
      }
    }

    const inflight = this.probingQuota.get(resolvedId);
    if (inflight) {
      return inflight;
    }

    const engine = this.resolveEngineCandidate(resolvedId);
    if (!engine?.getQuota) {
      return undefined;
    }

    const task = (async () => {
      try {
        const quota = await engine.getQuota!();
        if (quota) {
          this.quotaCache.set(resolvedId, {
            value: quota,
            cachedAt: Date.now(),
          });
        }
        return quota;
      } catch (error: unknown) {
        throw mapEngineError(error);
      }
    })().finally(() => {
      this.probingQuota.delete(resolvedId);
    });

    this.probingQuota.set(resolvedId, task);
    return task;
  }

  getTuiActions(engineId: string): EngineTuiAction[] {
    const engine = this.resolveEngineCandidate(engineId);
    if (!engine?.getTuiActions) {
      return [];
    }
    return engine.getTuiActions();
  }

  resolveTuiAction(
    engineId: string,
    actionId: string,
  ): EngineTuiAction | undefined {
    return this.getTuiActions(engineId).find(
      (action) => action.id === actionId,
    );
  }

  /**
   * Tiered session listing for reconcile:
   * - Tier 1: Zero-boot native local storage scan (`engine.listNativeSessions`)
   *   when available (OpenCode SQLite, Pi/OMP/Claude/Codex JSONL).
   * - Tier 2: Start the engine transport and call `engine.listSessions(...)`.
   */
  async listEngineSessions(
    engineId: string,
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    const resolvedId = ENGINE_ID_ALIASES[engineId] ?? engineId;
    const candidate = this.resolveEngineCandidate(resolvedId);
    if (candidate?.listNativeSessions) {
      try {
        const nativeSessions = await candidate.listNativeSessions(options);
        if (nativeSessions !== undefined) {
          return nativeSessions;
        }
      } catch {
        // Fall through to live transport listing.
      }
    }
    const engine = await this.getOrStartEngine(resolvedId);
    return engine.listSessions(options);
  }

  async readSessionHistory(
    engineId: string,
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    const engine = this.resolveEngineCandidate(engineId);
    if (!engine?.readHistory) {
      return undefined;
    }
    try {
      return await engine.readHistory(sessionId, options);
    } catch {
      return undefined;
    }
  }

  async listBackgroundTasks(
    engineId: string,
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<SessionBackgroundTask[] | undefined> {
    const engine = this.resolveEngineCandidate(engineId);
    if (!engine?.listBackgroundTasks) {
      return undefined;
    }
    try {
      return await engine.listBackgroundTasks(sessionId, options);
    } catch {
      return undefined;
    }
  }

  watchBackgroundTasks(
    engineId: string,
    sessionId: string,
    onChange: () => void,
  ): (() => void) | undefined {
    const engine = this.resolveEngineCandidate(engineId);
    if (!engine?.watchBackgroundTasks) {
      return undefined;
    }
    try {
      return engine.watchBackgroundTasks(sessionId, onChange);
    } catch {
      return undefined;
    }
  }

  async stopBackgroundTask(
    engineId: string,
    sessionId: string,
    taskId: string,
    options?: { force?: boolean; cwd?: string },
  ): Promise<StopBackgroundTaskResponse | undefined> {
    const engine = this.resolveEngineCandidate(engineId);
    if (!engine?.stopBackgroundTask) {
      return undefined;
    }
    return engine.stopBackgroundTask(sessionId, taskId, options);
  }

  async dispose(): Promise<void> {
    this.discoveryCache = undefined;
    await Promise.all(
      [...this.running.values()].map((engine) => engine.stop()),
    );
    this.running.clear();
  }
}

function mapEngineError(error: unknown): Error {
  if (
    error instanceof UnauthorizedError ||
    error instanceof BadGatewayError ||
    error instanceof NotFoundError
  ) {
    return error;
  }
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw.replace(/^ACP error \(-?\d+\):\s*/i, '').trim() || raw;
  const lower = cleaned.toLowerCase();
  if (
    lower.includes('authentication required') ||
    lower.includes('re-auth') ||
    lower.includes('reauth') ||
    lower.includes('--login') ||
    lower.includes('no browser is available') ||
    lower.includes('not logged in') ||
    lower.includes('not authenticated') ||
    lower.includes('unauthorized')
  ) {
    return new UnauthorizedError(cleaned);
  }
  return new BadGatewayError(cleaned);
}

async function waitForProbeCommands(session: {
  commands: readonly SlashCommandOption[];
  onEvent: (fn: (event: { payload?: unknown }) => void) => () => void;
}): Promise<void> {
  if (session.commands.length > 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (settleTimer) clearTimeout(settleTimer);
      clearTimeout(maxTimer);
      unsubscribe();
      resolve();
    };
    const maxTimer = setTimeout(finish, 600);
    const unsubscribe = session.onEvent((event) => {
      const payload = event.payload as Record<string, unknown> | undefined;
      if (payload?.['sessionUpdate'] === 'available_commands_update') {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(finish, 150);
      }
    });
  });
}

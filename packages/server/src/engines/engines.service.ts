import {
  BadGatewayException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  type OnModuleDestroy,
} from '@nestjs/common';
import type {
  Engine,
  EngineReadHistoryOptions,
  EngineRegistry,
  EngineSessionHistory,
} from '@morse/core';
import { CliEngineDiscoveryBatch, createDefaultEngines } from '@morse/engines';
import type { EngineInfo, EngineModelsResponse } from '@morse/protocol';

const ENGINE_ID_ALIASES: Record<string, string> = {
  antigravity: 'agy',
};

@Injectable()
export class EnginesService implements OnModuleDestroy {
  private readonly registry: EngineRegistry = createDefaultEngines();
  private readonly discovery = new CliEngineDiscoveryBatch();
  private readonly running = new Map<string, Engine>();
  private readonly starting = new Map<string, Promise<Engine>>();
  private readonly modelCache = new Map<
    string,
    { value: EngineModelsResponse; cachedAt: number }
  >();
  private readonly probingModels = new Map<
    string,
    Promise<EngineModelsResponse>
  >();
  private static readonly MODEL_CACHE_TTL_MS = 60_000;

  async listEngines(): Promise<EngineInfo[]> {
    const discovered = await this.discovery.resolve();
    return discovered.map((entry) => ({
      id: entry.engine.id,
      name: entry.engine.name,
      transport: entry.engine.transport,
      available: entry.available,
      ...(entry.executablePath ? { executablePath: entry.executablePath } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      capabilities: { ...entry.engine.capabilities },
    }));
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
      throw new NotFoundException(`Unknown engine: ${engineId}`);
    }

    const task = (async () => {
      try {
        const engine = this.registry.create(resolvedId);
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
        Date.now() - cached.cachedAt < EnginesService.MODEL_CACHE_TTL_MS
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
        const probeSession = await engine.createSession({ cwd: process.cwd() });
        const response: EngineModelsResponse = {
          models: [...probeSession.models],
          currentModelId: probeSession.currentModelId,
          modes: [...probeSession.modes],
          currentModeId: probeSession.currentModeId,
          thinkingLevels: [...probeSession.thinkingLevels],
          currentThinkingLevel: probeSession.currentThinkingLevel,
        };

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

  async readSessionHistory(
    engineId: string,
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    const resolvedId = ENGINE_ID_ALIASES[engineId] ?? engineId;
    const engine =
      this.running.get(resolvedId) ??
      (this.registry.has(resolvedId) ? this.registry.create(resolvedId) : undefined);
    if (!engine?.readHistory) {
      return undefined;
    }
    try {
      return await engine.readHistory(sessionId, options);
    } catch {
      return undefined;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(
      [...this.running.values()].map((engine) => engine.stop()),
    );
    this.running.clear();
  }
}

function mapEngineError(error: unknown): Error {
  if (
    error instanceof UnauthorizedException ||
    error instanceof BadGatewayException ||
    error instanceof NotFoundException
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
    lower.includes('unauthorized')
  ) {
    return new UnauthorizedException(cleaned);
  }
  return new BadGatewayException(cleaned);
}

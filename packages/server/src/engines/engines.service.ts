import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type {
  Engine,
  EngineReadHistoryOptions,
  EngineSessionHistory,
} from '@morse/core';
import type {
  EngineInfo,
  EngineModelsResponse,
  EngineQuota,
  EngineTuiAction,
  SlashCommandOption,
} from '@morse/protocol';
import { EnginesRuntime } from '@morse/runtime';
import { wrapRuntimeAsync } from '../runtime-errors.js';

@Injectable()
export class EnginesService implements OnModuleDestroy {
  readonly runtime = new EnginesRuntime();

  listEngines(): Promise<EngineInfo[]> {
    return wrapRuntimeAsync(() => this.runtime.listEngines());
  }

  getOrStartEngine(engineId: string): Promise<Engine> {
    return wrapRuntimeAsync(() => this.runtime.getOrStartEngine(engineId));
  }

  getEngineModels(
    engineId: string,
    refresh = false,
  ): Promise<EngineModelsResponse> {
    return wrapRuntimeAsync(() =>
      this.runtime.getEngineModels(engineId, refresh),
    );
  }

  getEngineQuota(
    engineId: string,
    refresh = false,
  ): Promise<EngineQuota | undefined> {
    return wrapRuntimeAsync(() =>
      this.runtime.getEngineQuota(engineId, refresh),
    );
  }

  getTuiActions(engineId: string): EngineTuiAction[] {
    return this.runtime.getTuiActions(engineId);
  }

  getCachedCommands(engineId: string): SlashCommandOption[] | undefined {
    return this.runtime.getCachedCommands(engineId);
  }

  cacheEngineCommands(
    engineId: string,
    commands: readonly SlashCommandOption[],
  ): void {
    this.runtime.cacheEngineCommands(engineId, commands);
  }

  readSessionHistory(
    engineId: string,
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    return wrapRuntimeAsync(() =>
      this.runtime.readSessionHistory(engineId, sessionId, options),
    );
  }

  onModuleDestroy(): Promise<void> {
    return this.runtime.dispose();
  }
}

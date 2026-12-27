import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  EngineInfo,
  EngineQuota,
  EngineTuiAction,
  SessionDetail,
  SlashCommandOption,
} from '@morse/protocol';
import type { ModelOption } from '@features/composer/components/chat-composer/chat-composer';
import { extractApiErrorMessage } from '@core/utils/api-error';
import type { SessionComposerControls } from '@features/composer/services/composer-state.service';
import { EngineApiService } from '@core/api/engine-api.service';

export interface ResolvedComposerControls {
  modelId: string;
  modeId: string | undefined;
  thinkingLevel: string | undefined;
}

const QUOTA_FRESH_MS = 60_000;

/**
 * Owns the available engine list, per-engine model/mode/thinking/command
 * catalogs, quota cache, TUI action lists, and label formatters.
 */
@Injectable({ providedIn: 'root' })
export class EngineCatalogService {
  private readonly engineApi = inject(EngineApiService);

  readonly engines = signal<EngineInfo[]>([]);
  readonly loadingEngines = signal(true);
  readonly loadingModels = signal(false);
  readonly selectedEngineId = signal<string | null>(null);
  readonly engineCatalogForId = signal<string | null>(null);
  readonly engineModels = signal<ModelOption[]>([]);
  readonly engineModes = signal<ModelOption[]>([]);
  readonly engineThinkingLevels = signal<ModelOption[]>([]);
  readonly engineCommands = signal<SlashCommandOption[]>([]);
  readonly engineQuotaById = signal<ReadonlyMap<string, EngineQuota>>(
    new Map(),
  );
  readonly quotaLoadingById = signal<ReadonlySet<string>>(new Set());
  readonly quotaErrorById = signal<ReadonlyMap<string, string>>(new Map());
  readonly quotaCheckedById = signal<ReadonlySet<string>>(new Set());
  readonly quotaLoading = computed(() => this.quotaLoadingById().size > 0);
  readonly tuiActionsByEngine = signal<ReadonlyMap<string, EngineTuiAction[]>>(
    new Map(),
  );

  private readonly quotaCheckedAtById = new Map<string, number>();

  private readonly engineCatalogDefaults = new Map<
    string,
    SessionComposerControls
  >();
  private modelLoadSeq = 0;

  async loadEngines(
    preferredEngineId?: string,
    onSelected?: (engineId: string) => void,
  ): Promise<string | undefined> {
    this.loadingEngines.set(true);
    try {
      const list = await this.engineApi.listEngines();
      this.engines.set(list);
      const preferred = preferredEngineId
        ? list.find((e) => e.available && e.id === preferredEngineId)
        : undefined;
      const firstAvailable = preferred ?? list.find((e) => e.available);
      if (firstAvailable && !this.selectedEngineId()) {
        this.selectedEngineId.set(firstAvailable.id);
        onSelected?.(firstAvailable.id);
        return firstAvailable.id;
      }
      return undefined;
    } catch {
      this.engines.set([]);
      return undefined;
    } finally {
      this.loadingEngines.set(false);
    }
  }

  async loadEngineModels(
    engineId: string,
    callbacks?: {
      onLoaded?: () => void;
      onError?: (message: string) => void;
    },
  ): Promise<void> {
    if (
      this.engineCatalogForId() === engineId &&
      this.engineModels().length > 0
    ) {
      this.loadingModels.set(false);
      callbacks?.onLoaded?.();
      return;
    }

    const seq = ++this.modelLoadSeq;
    this.loadingModels.set(true);
    if (this.engineCatalogForId() !== engineId) {
      this.engineCatalogForId.set(null);
      this.engineModels.set([]);
      this.engineModes.set([]);
      this.engineThinkingLevels.set([]);
      this.engineCommands.set([]);
    }
    try {
      const response = await this.engineApi.getEngineModels(engineId);
      if (seq !== this.modelLoadSeq) {
        return;
      }
      this.engineCatalogForId.set(engineId);
      this.engineCatalogDefaults.set(engineId, {
        ...(response.currentModelId ? { modelId: response.currentModelId } : {}),
        ...(response.currentModeId ? { modeId: response.currentModeId } : {}),
        ...(response.currentThinkingLevel
          ? { thinkingLevel: response.currentThinkingLevel }
          : {}),
      });
      this.engineModels.set(
        response.models.map((m) => ({
          id: m.id,
          label: m.name,
          provider: m.provider,
          description: m.description,
          contextWindow: m.contextWindow,
          outputLimit: m.outputLimit,
          capabilities: m.capabilities,
        })),
      );
      this.engineModes.set(
        (response.modes ?? []).map((m) => ({
          id: m.id,
          label: m.name,
          description: m.description,
        })),
      );
      this.engineThinkingLevels.set(
        (response.thinkingLevels ?? []).map((t) => ({
          id: t.id,
          label: t.name,
        })),
      );
      this.engineCommands.set(response.commands ?? []);
      callbacks?.onLoaded?.();
    } catch (error) {
      if (seq !== this.modelLoadSeq) {
        return;
      }
      this.engineCatalogForId.set(null);
      this.engineModels.set([]);
      this.engineModes.set([]);
      this.engineThinkingLevels.set([]);
      this.engineCommands.set([]);
      callbacks?.onError?.(
        extractApiErrorMessage(error, 'Failed to load engine models'),
      );
    } finally {
      if (seq === this.modelLoadSeq) {
        this.loadingModels.set(false);
      }
    }
  }

  async loadEngineQuota(engineId: string, refresh: boolean): Promise<void> {
    if (this.quotaLoadingById().has(engineId)) {
      return;
    }
    if (!refresh) {
      const existing = this.engineQuotaById().get(engineId);
      if (existing) {
        const ageMs = Date.now() - Date.parse(existing.fetchedAt);
        if (Number.isFinite(ageMs) && ageMs < QUOTA_FRESH_MS) {
          return;
        }
      } else {
        const checkedAt = this.quotaCheckedAtById.get(engineId);
        if (
          checkedAt !== undefined &&
          !this.quotaErrorById().has(engineId) &&
          Date.now() - checkedAt < QUOTA_FRESH_MS
        ) {
          return;
        }
      }
    }
    this.quotaLoadingById.update((prev) => {
      const next = new Set(prev);
      next.add(engineId);
      return next;
    });
    this.quotaErrorById.update((prev) => {
      if (!prev.has(engineId)) return prev;
      const next = new Map(prev);
      next.delete(engineId);
      return next;
    });
    try {
      const quota = await this.engineApi.getEngineQuota(engineId, refresh);
      this.quotaCheckedAtById.set(engineId, Date.now());
      this.quotaCheckedById.update((prev) => {
        if (prev.has(engineId)) return prev;
        const next = new Set(prev);
        next.add(engineId);
        return next;
      });
      if (quota) {
        this.engineQuotaById.update((prev) => {
          const next = new Map(prev);
          next.set(engineId, quota);
          return next;
        });
      } else {
        this.engineQuotaById.update((prev) => {
          if (!prev.has(engineId)) return prev;
          const next = new Map(prev);
          next.delete(engineId);
          return next;
        });
      }
    } catch (error) {
      this.quotaErrorById.update((prev) => {
        const next = new Map(prev);
        next.set(
          engineId,
          extractApiErrorMessage(error, 'Failed to load quota'),
        );
        return next;
      });
    } finally {
      this.quotaLoadingById.update((prev) => {
        if (!prev.has(engineId)) return prev;
        const next = new Set(prev);
        next.delete(engineId);
        return next;
      });
    }
  }

  async loadAllEngineQuotas(refresh: boolean): Promise<void> {
    const quotaEngines = this.engines().filter(
      (engine) => engine.available && engine.capabilities?.quota === true,
    );
    await Promise.allSettled(
      quotaEngines.map((engine) => this.loadEngineQuota(engine.id, refresh)),
    );
  }

  async loadEngineTuiActions(engineId: string): Promise<void> {
    try {
      const actions = await this.engineApi.getEngineTuiActions(engineId);
      this.tuiActionsByEngine.update((prev) => {
        const next = new Map(prev);
        next.set(engineId, actions);
        return next;
      });
    } catch {
      // Non-fatal: simply omit TUI actions if lookup fails
    }
  }

  resolveControlsForScope(
    engineId: string | null,
    detail: SessionDetail | null | undefined,
    saved: SessionComposerControls | undefined,
  ): ResolvedComposerControls {
    const defaults = engineId
      ? this.engineCatalogDefaults.get(engineId)
      : undefined;

    const modelOptions = this.controlOptionsForSession(
      detail?.models,
      this.engineModels(),
      engineId ?? '',
    );
    const modeOptions = this.controlOptionsForSession(
      detail?.modes,
      this.engineModes(),
      engineId ?? '',
    );
    const thinkingOptions = this.controlOptionsForSession(
      detail?.thinkingLevels,
      this.engineThinkingLevels(),
      engineId ?? '',
    );

    return {
      modelId:
        this.resolveSelectedControlId(
          modelOptions,
          saved?.modelId,
          detail?.currentModelId,
          defaults?.modelId,
        ) ?? 'default',
      modeId: this.resolveSelectedControlId(
        modeOptions,
        saved?.modeId,
        detail?.currentModeId,
        defaults?.modeId,
      ),
      thinkingLevel: this.resolveSelectedControlId(
        thinkingOptions,
        saved?.thinkingLevel,
        detail?.currentThinkingLevel,
        defaults?.thinkingLevel,
      ),
    };
  }

  formatEngineName(engineId: string | undefined): string {
    if (!engineId) return '';
    const hit = this.engines().find((e) => e.id === engineId);
    if (hit?.name) return hit.name;
    return engineId.charAt(0).toUpperCase() + engineId.slice(1);
  }

  formatModelLabel(
    rawId: string | undefined,
    activeModelId: string,
    availableModels: readonly ModelOption[],
    sameEngine: boolean,
  ): string | null {
    if (rawId) {
      if (sameEngine) {
        const hit = availableModels.find(
          (m) => m.id === rawId || m.id.endsWith(`/${rawId}`),
        );
        if (hit) return hit.label;
      }
      const slash = rawId.indexOf('/');
      return slash >= 0 ? rawId.slice(slash + 1) : rawId;
    }
    if (sameEngine && activeModelId && activeModelId !== 'default') {
      const hit = availableModels.find((m) => m.id === activeModelId);
      if (hit) return hit.label;
    }
    return null;
  }

  formatThinkingLabel(
    level: string | undefined,
    availableThinkingLevels: readonly ModelOption[],
  ): string | null {
    if (!level) return null;
    const hit = availableThinkingLevels.find((t) => t.id === level);
    if (hit) return hit.label;
    return level.charAt(0).toUpperCase() + level.slice(1);
  }

  private resolveSelectedControlId(
    options: readonly { id: string }[],
    ...candidates: Array<string | undefined>
  ): string | undefined {
    for (const id of candidates) {
      if (id && options.some((option) => option.id === id)) {
        return id;
      }
    }
    return options[0]?.id;
  }

  private controlOptionsForSession(
    detailOptions: readonly { id: string }[] | undefined,
    catalogOptions: readonly { id: string }[],
    engineId: string,
  ): readonly { id: string }[] {
    if (detailOptions?.length) {
      return detailOptions;
    }
    return this.engineCatalogForId() === engineId ? catalogOptions : [];
  }
}

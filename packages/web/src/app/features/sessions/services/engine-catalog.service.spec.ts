import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineApiService } from '@core/api/engine-api.service';
import { EngineCatalogService } from './engine-catalog.service';

describe('EngineCatalogService', () => {
  let apiMock: {
    listEngines: ReturnType<typeof vi.fn>;
    getEngineModels: ReturnType<typeof vi.fn>;
    getEngineQuota: ReturnType<typeof vi.fn>;
    getEngineTuiActions: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    apiMock = {
      listEngines: vi.fn(),
      getEngineModels: vi.fn(),
      getEngineQuota: vi.fn(),
      getEngineTuiActions: vi.fn(),
    };

    TestBed.configureTestingModule({
      providers: [{ provide: EngineApiService, useValue: apiMock }],
    });
  });

  it('selects preferred available engine and falls back to first available', async () => {
    apiMock.listEngines.mockResolvedValue([
      { id: 'claude', name: 'Claude', transport: 'acp', available: true },
      { id: 'codex', name: 'Codex', transport: 'acp', available: true },
    ]);

    const catalog = TestBed.inject(EngineCatalogService);
    const chosen = await catalog.loadEngines('codex');

    expect(chosen).toBe('codex');
    expect(catalog.selectedEngineId()).toBe('codex');
    expect(catalog.formatEngineName('codex')).toBe('Codex');
    expect(catalog.formatEngineName('unknown')).toBe('Unknown');
  });

  it('loads models, modes, thinking levels, and resolves valid defaults', async () => {
    apiMock.getEngineModels.mockResolvedValue({
      models: [
        { id: 'm1', name: 'Model One' },
        { id: 'm2', name: 'Model Two' },
      ],
      currentModelId: 'stale-model',
      modes: [{ id: 'build', name: 'Build' }],
      currentModeId: 'build',
      thinkingLevels: [{ id: 'high', name: 'High' }],
      currentThinkingLevel: 'high',
      commands: [],
    });

    const catalog = TestBed.inject(EngineCatalogService);
    const onLoaded = vi.fn();
    await catalog.loadEngineModels('claude', { onLoaded });

    expect(onLoaded).toHaveBeenCalledTimes(1);
    expect(catalog.engineCatalogForId()).toBe('claude');
    expect(catalog.resolveControlsForScope('claude', null, undefined)).toEqual({
      modelId: 'm1',
      modeId: 'build',
      thinkingLevel: 'high',
    });
    expect(
      catalog.formatModelLabel('m2', 'm1', catalog.engineModels(), true),
    ).toBe('Model Two');
    expect(
      catalog.formatThinkingLabel('high', catalog.engineThinkingLevels()),
    ).toBe('High');
  });

  it('caches quota for 60s unless refresh is requested', async () => {
    apiMock.getEngineQuota.mockResolvedValue({
      engineId: 'claude',
      fetchedAt: new Date().toISOString(),
      groups: [],
    });

    const catalog = TestBed.inject(EngineCatalogService);
    await catalog.loadEngineQuota('claude', false);
    await catalog.loadEngineQuota('claude', false);
    expect(apiMock.getEngineQuota).toHaveBeenCalledTimes(1);

    await catalog.loadEngineQuota('claude', true);
    expect(apiMock.getEngineQuota).toHaveBeenCalledTimes(2);
  });

  it('loads all quota-capable available engines concurrently with isolated errors', async () => {
    apiMock.listEngines.mockResolvedValue([
      {
        id: 'agy',
        name: 'Antigravity',
        transport: 'acp',
        available: true,
        capabilities: {
          streaming: true,
          modes: true,
          models: true,
          resume: true,
          messageEdit: false,
          messageFork: true,
          quota: true,
        },
      },
      {
        id: 'claude',
        name: 'Claude Code',
        transport: 'acp',
        available: true,
        capabilities: {
          streaming: true,
          modes: true,
          models: true,
          resume: true,
          messageEdit: false,
          messageFork: true,
          quota: true,
        },
      },
      {
        id: 'pi',
        name: 'Pi',
        transport: 'acp',
        available: true,
        capabilities: {
          streaming: true,
          modes: false,
          models: true,
          resume: true,
          messageEdit: false,
          messageFork: true,
        },
      },
    ]);
    apiMock.getEngineQuota.mockImplementation(async (id: string) => {
      if (id === 'claude') {
        throw { error: { message: 'Claude Code is not authenticated' } };
      }
      return {
        engineId: id,
        fetchedAt: new Date().toISOString(),
        groups: [],
      };
    });

    const catalog = TestBed.inject(EngineCatalogService);
    await catalog.loadEngines();
    await catalog.loadAllEngineQuotas(false);

    expect(apiMock.getEngineQuota).toHaveBeenCalledTimes(2);
    expect(catalog.engineQuotaById().get('agy')?.engineId).toBe('agy');
    expect(catalog.quotaErrorById().get('agy')).toBeUndefined();
    expect(catalog.quotaErrorById().get('claude')).toBe(
      'Claude Code is not authenticated',
    );
    expect(catalog.quotaCheckedById().has('agy')).toBe(true);
    expect(catalog.quotaLoading()).toBe(false);
  });

  it('clears catalog and calls onError when getEngineModels fails', async () => {
    apiMock.getEngineModels.mockRejectedValue({
      error: { message: 'Authentication required' },
    });

    const catalog = TestBed.inject(EngineCatalogService);
    const onError = vi.fn();
    await catalog.loadEngineModels('claude', { onError });

    expect(catalog.engineCatalogForId()).toBeNull();
    expect(catalog.engineModels()).toEqual([]);
    expect(onError).toHaveBeenCalledWith('Authentication required');
  });
});

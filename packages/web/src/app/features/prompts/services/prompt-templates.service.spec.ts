import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import type { PromptTemplate } from '@morse/protocol';
import { PromptTemplateApiService } from '@core/api/prompt-template-api.service';
import { PromptTemplatesService } from './prompt-templates.service';

function makeTemplate(id: string, name: string): PromptTemplate {
  return {
    id,
    name,
    args: [],
    body: `Prompt body for ${name}`,
    source: 'morse',
    scope: 'global',
    editable: true,
  };
}

describe('PromptTemplatesService', () => {
  it('coalesces ensureLoaded into an in-flight load for the same cwd so templates are populated before resolving', async () => {
    let resolveFirst!: (items: PromptTemplate[]) => void;
    const list = vi.fn().mockImplementation(
      () =>
        new Promise<PromptTemplate[]>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    TestBed.configureTestingModule({
      providers: [
        {
          provide: PromptTemplateApiService,
          useValue: { list },
        },
      ],
    });
    const service = TestBed.inject(PromptTemplatesService);

    const loadPromise = service.load('/repo');
    const ensurePromise = service.ensureLoaded('/repo');

    expect(list).toHaveBeenCalledTimes(1);

    const expected = [makeTemplate('global:commit-msg', 'commit-msg')];
    resolveFirst(expected);

    const [loadedA, loadedB] = await Promise.all([loadPromise, ensurePromise]);
    expect(loadedA).toEqual(expected);
    expect(loadedB).toEqual(expected);
    expect(service.templates()).toEqual(expected);
    expect(service.loading()).toBe(false);
  });

  it('waits for superseding load before resolving an earlier caller', async () => {
    const resolvers: Array<(items: PromptTemplate[]) => void> = [];
    const list = vi.fn().mockImplementation(
      () =>
        new Promise<PromptTemplate[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    TestBed.configureTestingModule({
      providers: [
        {
          provide: PromptTemplateApiService,
          useValue: { list },
        },
      ],
    });
    const service = TestBed.inject(PromptTemplatesService);

    const first = service.load('/repo-a');
    const second = service.load('/repo-b');
    expect(list).toHaveBeenCalledTimes(2);

    // First request resolves before the superseding second request finishes.
    resolvers[0]!([makeTemplate('global:stale', 'stale')]);
    const latest = [makeTemplate('global:commit-msg', 'commit-msg')];
    resolvers[1]!(latest);

    const [resFirst, resSecond] = await Promise.all([first, second]);
    expect(resFirst).toEqual(latest);
    expect(resSecond).toEqual(latest);
    expect(service.templates()).toEqual(latest);
  });
});

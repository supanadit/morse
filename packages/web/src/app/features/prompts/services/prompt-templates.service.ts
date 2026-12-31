import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  DeletePromptTemplateRequest,
  DiscoveredPromptTemplate,
  ParsePromptTemplateRequest,
  PromptTemplate,
  SavePromptTemplateRequest,
} from '@morse/protocol';
import { PromptTemplateApiService } from '@core/api/prompt-template-api.service';
import { extractApiErrorMessage } from '@core/utils/api-error';

@Injectable({ providedIn: 'root' })
export class PromptTemplatesService {
  private readonly api = inject(PromptTemplateApiService);

  private readonly _templates = signal<PromptTemplate[]>([]);
  private readonly _loading = signal(false);
  private readonly _error = signal<string | null>(null);
  private loadedForCwd: string | undefined | null = null;
  private inFlight: {
    key: string | undefined;
    promise: Promise<PromptTemplate[]>;
  } | null = null;
  private requestSeq = 0;

  readonly templates = this._templates.asReadonly();
  readonly loading = this._loading.asReadonly();
  readonly error = this._error.asReadonly();

  /**
   * Deduplicated templates by slash command name (project scope overrides global).
   */
  readonly effectiveTemplates = computed<PromptTemplate[]>(() => {
    const byName = new Map<string, PromptTemplate>();
    for (const tpl of this._templates()) {
      if (!byName.has(tpl.name) || tpl.scope === 'project') {
        byName.set(tpl.name, tpl);
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  });

  async ensureLoaded(cwd?: string): Promise<PromptTemplate[]> {
    const key = cwd?.trim() || undefined;
    if (this.inFlight && this.inFlight.key === key) {
      return this.inFlight.promise;
    }
    if (this.loadedForCwd === key && !this._loading()) {
      return this._templates();
    }
    return this.load(key);
  }

  async load(cwd?: string): Promise<PromptTemplate[]> {
    const key = cwd?.trim() || undefined;
    const seq = ++this.requestSeq;
    this._loading.set(true);
    this._error.set(null);

    const run = (async (): Promise<PromptTemplate[]> => {
      try {
        const list = await this.api.list(key);
        if (seq !== this.requestSeq) {
          return this.inFlight ? this.inFlight.promise : this._templates();
        }
        this.loadedForCwd = key;
        this._templates.set(list);
        return list;
      } catch (error) {
        if (seq !== this.requestSeq) {
          return this.inFlight ? this.inFlight.promise : this._templates();
        }
        this._error.set(
          extractApiErrorMessage(error, 'Failed to load prompt templates'),
        );
        return this._templates();
      } finally {
        if (seq === this.requestSeq) {
          this._loading.set(false);
          this.inFlight = null;
        }
      }
    })();

    this.inFlight = { key, promise: run };
    return run;
  }

  async save(payload: SavePromptTemplateRequest): Promise<PromptTemplate> {
    const saved = await this.api.save(payload);
    await this.load(payload.cwd ?? this.loadedForCwd ?? undefined);
    return saved;
  }

  async remove(payload: DeletePromptTemplateRequest): Promise<boolean> {
    const res = await this.api.delete(payload);
    await this.load(payload.cwd ?? this.loadedForCwd ?? undefined);
    return res.deleted;
  }

  parse(payload: ParsePromptTemplateRequest): Promise<PromptTemplate> {
    return this.api.parse(payload);
  }

  discover(cwd?: string): Promise<DiscoveredPromptTemplate[]> {
    return this.api.discover(cwd);
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { PromptTemplate } from '@morse/protocol';
import { PromptTemplatesService } from '@features/prompts/services/prompt-templates.service';

/**
 * Left rail sidebar view for browsing, filtering, creating, importing, and
 * opening prompt templates in workbench editor tabs.
 */
@Component({
  selector: 'app-prompt-sidebar',
  templateUrl: './prompt-sidebar.html',
  styleUrl: './prompt-sidebar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PromptSidebar {
  private readonly store = inject(PromptTemplatesService);

  readonly activeTemplateId = input<string | null>(null);
  readonly workspaceCwd = input<string | undefined>(undefined);

  readonly openTemplate = output<PromptTemplate>();
  readonly createNew = output<void>();
  readonly openImport = output<void>();
  readonly useTemplate = output<PromptTemplate>();
  readonly templateDeleted = output<PromptTemplate>();

  protected readonly templates = this.store.templates;
  protected readonly loading = this.store.loading;
  protected readonly loadError = this.store.error;

  protected readonly searchQuery = signal('');
  protected readonly confirmDeleteId = signal<string | null>(null);
  protected readonly deleting = signal(false);

  protected readonly filteredTemplates = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const list = this.templates();
    if (!q) return list;
    return list.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.description?.toLowerCase().includes(q) ||
        t.source.toLowerCase().includes(q),
    );
  });

  protected readonly projectTemplates = computed(() =>
    this.filteredTemplates().filter((t) => t.scope === 'project'),
  );

  protected readonly globalTemplates = computed(() =>
    this.filteredTemplates().filter((t) => t.scope === 'global'),
  );

  protected onSearchInput(event: Event): void {
    this.searchQuery.set((event.target as HTMLInputElement).value);
  }

  protected onRefresh(): void {
    void this.store.load(this.workspaceCwd());
  }

  protected requestDelete(tpl: PromptTemplate): void {
    this.confirmDeleteId.set(tpl.id);
  }

  protected cancelDelete(): void {
    this.confirmDeleteId.set(null);
  }

  protected async confirmDelete(tpl: PromptTemplate): Promise<void> {
    this.deleting.set(true);
    try {
      await this.store.remove({
        name: tpl.name,
        scope: tpl.scope,
        cwd: tpl.scope === 'project' ? this.workspaceCwd() : undefined,
      });
      this.confirmDeleteId.set(null);
      this.templateDeleted.emit(tpl);
    } finally {
      this.deleting.set(false);
    }
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import {
  deriveArgumentHint,
  isValidPromptTemplateName,
  normalizePromptTemplateName,
  renderPromptTemplate,
  type PromptTemplate,
} from '@morse/protocol';
import { renderMarkdown } from '@shared/utils/markdown';
import { PromptTemplatesService } from '@features/prompts/services/prompt-templates.service';
import {
  PromptTabsService,
  nextEditableArgKey,
  type PromptTabDraft,
  type PromptTabState,
} from '@features/prompts/services/prompt-tabs.service';
import {
  findUnusedArgs,
  syncEditableArgsFromBody,
  toProtocolArgs,
} from '@features/prompts/utils/prompt-draft.util';
import {
  CodeEditorSurface,
  type CodeEditorCursor,
} from '@features/workspace/components/code-editor-modal/code-editor-surface';
import { extractApiErrorMessage } from '@core/utils/api-error';

type PromptViewMode = 'edit' | 'preview' | 'import';

/**
 * Full-height CodeMirror 6 prompt template editor styled like `FilePreview`:
 * compact toolbar at top, syntax-highlighted editor with line numbers in the
 * stage, and status footer at bottom. Metadata, arguments, and test preview
 * live in the contextual right-sidebar `PromptInspector`.
 */
@Component({
  selector: 'app-prompt-editor',
  imports: [CodeEditorSurface],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './prompt-editor.html',
  styleUrl: './prompt-editor.css',
  host: {
    '(keydown.control.s)': 'onSaveShortcut($event)',
    '(keydown.meta.s)': 'onSaveShortcut($event)',
  },
})
export class PromptEditor {
  private readonly store = inject(PromptTemplatesService);
  private readonly promptTabs = inject(PromptTabsService);
  private readonly sanitizer = inject(DomSanitizer);

  readonly tab = input.required<PromptTabState>();
  readonly workspaceCwd = input<string | undefined>(undefined);
  readonly inspectorOpen = input<boolean>(false);

  readonly saved = output<{ previousTabId: string; template: PromptTemplate }>();
  readonly deleted = output<{ tabId: string; template: PromptTemplate }>();
  readonly useTemplate = output<PromptTemplate>();
  readonly toggleInspector = output<void>();

  protected readonly viewMode = signal<PromptViewMode>('edit');
  protected readonly wordWrap = signal(true);
  protected readonly cursor = signal<CodeEditorCursor>({ line: 1, col: 1 });
  protected readonly saving = signal(false);
  protected readonly deleting = signal(false);
  protected readonly normalizing = signal(false);
  protected readonly confirmDelete = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly statusMessage = signal<string | null>(null);
  private statusTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      if (this.statusTimer) clearTimeout(this.statusTimer);
    });
  }

  protected setStatusMessage(message: string | null): void {
    if (this.statusTimer) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
    this.statusMessage.set(message);
    if (message) {
      this.statusTimer = setTimeout(() => {
        this.statusTimer = null;
        this.statusMessage.set(null);
      }, 3500);
    }
  }

  protected dismissBanner(): void {
    this.formError.set(null);
    this.setStatusMessage(null);
  }

  protected readonly bodyPlaceholder =
    'Write your Markdown prompt template… Use {{name}}, {{name:default}}, or {{name?}}';
  protected readonly importPlaceholder =
    'Paste a Pi ($1, ${1:-default}, $@, $ARGUMENTS), OpenCode ($ARGUMENTS), or Morse Markdown template…';

  protected readonly draft = computed<PromptTabDraft>(() => this.tab().draft);
  protected readonly effectiveMode = computed<PromptViewMode>(() =>
    this.draft().mode === 'import' ? 'import' : this.viewMode(),
  );
  protected readonly protocolArgs = computed(() =>
    toProtocolArgs(this.draft().args),
  );
  protected readonly derivedHint = computed(() =>
    deriveArgumentHint(this.protocolArgs()),
  );
  protected readonly currentTemplate = computed(() => this.tab().template);
  protected readonly isExisting = computed(() => Boolean(this.tab().template));

  protected readonly previewSource = computed(() =>
    renderPromptTemplate(
      { body: this.draft().body, args: this.protocolArgs() },
      this.draft().testValues,
    ),
  );

  protected readonly previewHtml = computed<SafeHtml>(() =>
    this.sanitizer.bypassSecurityTrustHtml(renderMarkdown(this.previewSource())),
  );

  protected readonly activeText = computed(() => {
    const mode = this.effectiveMode();
    if (mode === 'import') return this.draft().importRaw;
    if (mode === 'preview') return this.previewSource();
    return this.draft().body;
  });

  protected readonly lineCount = computed(() => {
    const text = this.activeText();
    return text ? text.split('\n').length : 1;
  });

  protected readonly byteLabel = computed(() => {
    const len = this.activeText().length;
    return len >= 1024 ? `${(len / 1024).toFixed(1)} KB` : `${len} B`;
  });

  protected readonly canSave = computed(() => {
    const cleanName = normalizePromptTemplateName(this.draft().name);
    return (
      !this.saving() &&
      isValidPromptTemplateName(cleanName) &&
      this.draft().body.trim().length > 0 &&
      (this.draft().editingScope === 'global' || Boolean(this.workspaceCwd()))
    );
  });

  protected setMode(next: PromptViewMode): void {
    this.dismissBanner();
    if (next === 'preview') {
      this.cursor.set({ line: 1, col: 1 });
    }
    if (next === 'import') {
      this.viewMode.set('import');
      this.promptTabs.updateDraft(this.tab().id, {
        mode: 'import',
        importName: this.draft().importName || this.draft().name,
      });
      return;
    }
    this.viewMode.set(next);
    if (this.draft().mode === 'import') {
      this.promptTabs.updateDraft(this.tab().id, { mode: 'edit' });
    }
  }

  protected onCodeChange(next: string): void {
    if (this.effectiveMode() === 'import') {
      this.promptTabs.updateDraft(this.tab().id, {
        importRaw: next,
        dirty: true,
      });
      return;
    }
    this.promptTabs.updateDraft(this.tab().id, {
      body: next,
      dirty: true,
    });
  }

  protected onPreviewClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    const copyBtn = target?.closest('.md-copy-btn') as HTMLElement | null;
    if (!copyBtn) return;
    const codeText =
      copyBtn.closest('.md-code-block')?.querySelector('code')?.textContent ??
      '';
    if (!codeText) return;
    void navigator.clipboard?.writeText(codeText).then(() => {
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1500);
    });
  }

  protected onSaveShortcut(event: Event): void {
    if (this.effectiveMode() === 'import') {
      event.preventDefault();
      void this.runNormalizeImport();
      return;
    }
    if (this.canSave()) {
      event.preventDefault();
      void this.save();
    }
  }

  protected syncArgsFromBody(): void {
    this.formError.set(null);
    const result = syncEditableArgsFromBody(
      this.draft().body,
      this.draft().args,
    );
    if (result.found === 0) {
      const unused = findUnusedArgs(this.draft().body, this.draft().args);
      this.setStatusMessage(
        unused.length > 0
          ? `No {{placeholders}} found. Unused argument${unused.length === 1 ? '' : 's'} recommended to delete: ${unused.map((a) => a.name || '(unnamed)').join(', ')}.`
          : 'No {{placeholders}} found. Switch to Import for Pi $1 / $ARGUMENTS syntax.',
      );
      return;
    }
    this.promptTabs.updateDraft(this.tab().id, {
      body: result.body,
      args: result.args,
      dirty: true,
    });
    const removedNotice =
      result.removed.length > 0
        ? ` Removed ${result.removed.length} unused: ${result.removed.map((a) => a.name || '(unnamed)').join(', ')}.`
        : '';
    this.setStatusMessage(
      `Synced ${result.found} argument${result.found === 1 ? '' : 's'} from body.${removedNotice}`,
    );
  }

  protected async runNormalizeImport(): Promise<void> {
    const raw = this.draft().importRaw.trim();
    if (!raw) {
      this.formError.set('Paste a Markdown prompt template to normalize.');
      return;
    }
    this.normalizing.set(true);
    this.dismissBanner();
    try {
      const normalized = await this.store.parse({
        raw,
        name: this.draft().importName.trim() || undefined,
        source: this.draft().importSource,
        scope: this.draft().editingScope,
      });
      this.viewMode.set('edit');
      this.promptTabs.updateDraft(this.tab().id, {
        mode: 'edit',
        source: normalized.source,
        name: this.draft().importName.trim()
          ? normalizePromptTemplateName(this.draft().importName)
          : this.draft().name,
        description: normalized.description ?? '',
        argumentHint: normalized.argumentHint ?? '',
        body: normalized.body,
        args: normalized.args.map((a) => ({
          key: nextEditableArgKey(),
          name: a.name,
          label: a.label,
          description: a.description ?? '',
          defaultValue: a.defaultValue ?? '',
          hasDefault: a.defaultValue !== undefined,
          required: a.required,
          placeholder: a.placeholder ?? '',
          variadic: Boolean(a.variadic),
        })),
        dirty: true,
      });
      this.setStatusMessage(
        `Normalized from ${normalized.source} (${normalized.args.length} arg${normalized.args.length === 1 ? '' : 's'}). Review and save.`,
      );
    } catch (error) {
      this.formError.set(
        extractApiErrorMessage(error, 'Failed to normalize template'),
      );
    } finally {
      this.normalizing.set(false);
    }
  }

  protected async save(): Promise<void> {
    const cleanName = normalizePromptTemplateName(this.draft().name);
    if (!isValidPromptTemplateName(cleanName)) {
      this.formError.set(
        'Set a valid command name in the Inspector (right sidebar).',
      );
      if (!this.inspectorOpen()) {
        this.toggleInspector.emit();
      }
      return;
    }
    if (!this.draft().body.trim()) {
      this.formError.set('Template body cannot be empty.');
      return;
    }

    this.saving.set(true);
    this.dismissBanner();
    try {
      const previousTabId = this.tab().id;
      const scope = this.draft().editingScope;
      const sameScopeRename =
        this.draft().originalScope === scope
          ? this.draft().previousName
          : undefined;
      const result = await this.store.save({
        name: cleanName,
        previousName: sameScopeRename,
        scope,
        cwd: scope === 'project' ? this.workspaceCwd() : undefined,
        description: this.draft().description.trim() || undefined,
        argumentHint: this.draft().argumentHint.trim() || undefined,
        args: this.protocolArgs(),
        body: this.draft().body.trim(),
        source: this.draft().source,
      });
      this.setStatusMessage(`Saved /${result.name} (${result.scope}).`);
      this.saved.emit({ previousTabId, template: result });
    } catch (error) {
      this.formError.set(
        extractApiErrorMessage(error, 'Failed to save prompt template'),
      );
    } finally {
      this.saving.set(false);
    }
  }

  protected async deleteCurrent(): Promise<void> {
    const tpl = this.currentTemplate();
    if (!tpl) return;
    this.deleting.set(true);
    this.formError.set(null);
    try {
      await this.store.remove({
        name: tpl.name,
        scope: tpl.scope,
        cwd: tpl.scope === 'project' ? this.workspaceCwd() : undefined,
      });
      this.deleted.emit({ tabId: this.tab().id, template: tpl });
    } catch (error) {
      this.formError.set(
        extractApiErrorMessage(error, 'Failed to delete prompt template'),
      );
    } finally {
      this.deleting.set(false);
    }
  }

  protected onUseCurrent(): void {
    const tpl = this.currentTemplate();
    if (tpl) {
      this.useTemplate.emit(tpl);
    }
  }
}

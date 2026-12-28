import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import {
  deriveArgumentHint,
  findMissingRequiredArgs,
  mapInlineArgsToValues,
  normalizePromptTemplateName,
  type DiscoveredPromptTemplate,
  type PromptTemplateArgInputType,
  type PromptTemplateScope,
  type PromptTemplateSource,
} from '@morse/protocol';
import { PromptTemplatesService } from '@features/prompts/services/prompt-templates.service';
import {
  PromptTabsService,
  nextEditableArgKey,
  type EditablePromptArg,
  type PromptTabDraft,
  type PromptTabState,
} from '@features/prompts/services/prompt-tabs.service';
import {
  findUnusedArgs,
  syncEditableArgsFromBody,
  toProtocolArgs,
} from '@features/prompts/utils/prompt-draft.util';
import { extractApiErrorMessage } from '@core/utils/api-error';

/**
 * Right-sidebar inspector exclusively active while editing a prompt template.
 * Holds metadata, the visual argument builder, import normalization options,
 * and the live interactive test preview so the main stage stays a clean,
 * full-height CodeMirror editor.
 */
@Component({
  selector: 'app-prompt-inspector',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './prompt-inspector.html',
  styleUrl: './prompt-inspector.css',
})
export class PromptInspector {
  private readonly store = inject(PromptTemplatesService);
  private readonly promptTabs = inject(PromptTabsService);

  readonly tab = input.required<PromptTabState>();
  readonly workspaceCwd = input<string | undefined>(undefined);
  readonly closePanel = output<void>();

  protected readonly argNameTitle = 'Placeholder identifier (used in {{name}})';

  protected readonly normalizing = signal(false);
  protected readonly discovering = signal(false);
  protected readonly discovered = signal<DiscoveredPromptTemplate[]>([]);
  protected readonly discoverLoaded = signal(false);
  protected readonly notice = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);

  protected readonly draft = computed<PromptTabDraft>(() => this.tab().draft);
  protected readonly existingNames = computed(
    () => new Set(this.store.templates().map((t) => t.name)),
  );
  protected readonly filteredDiscovered = computed(() => {
    const rawQuery = normalizePromptTemplateName(this.draft().importName).toLowerCase();
    const sourceFilter = this.draft().importSource;
    return this.discovered().filter((item) => {
      if (sourceFilter !== 'auto' && sourceFilter !== 'morse' && item.source !== sourceFilter) {
        return false;
      }
      if (!rawQuery) return true;
      return (
        item.name.toLowerCase().includes(rawQuery) ||
        item.description?.toLowerCase().includes(rawQuery) ||
        item.source.toLowerCase().includes(rawQuery) ||
        item.scope.toLowerCase().includes(rawQuery)
      );
    });
  });

  constructor() {
    effect(() => {
      const isImport = this.tab().draft.mode === 'import';
      const cwd = this.workspaceCwd();
      if (!isImport) return;
      untracked(() => {
        if (!this.discoverLoaded()) {
          void this.refreshDiscovered(cwd);
        }
      });
    });
  }

  protected async refreshDiscovered(cwd = this.workspaceCwd()): Promise<void> {
    this.discovering.set(true);
    this.error.set(null);
    try {
      const found = await this.store.discover(cwd);
      this.discovered.set(found);
      this.discoverLoaded.set(true);
    } catch (err) {
      this.error.set(
        extractApiErrorMessage(err, 'Failed to discover external templates'),
      );
    } finally {
      this.discovering.set(false);
    }
  }

  protected pickDiscovered(item: DiscoveredPromptTemplate): void {
    this.error.set(null);
    this.patchField({
      importName: item.name,
      importSource: item.source,
      importRaw: item.raw,
      editingScope:
        item.scope === 'project' && this.workspaceCwd() ? 'project' : 'global',
    });
    this.notice.set(
      `Loaded /${item.name} from ${item.source} (${item.scope}). Click "Normalize to Morse" to convert.`,
    );
  }
  protected readonly protocolArgs = computed(() =>
    toProtocolArgs(this.draft().args),
  );
  protected readonly derivedHint = computed(() =>
    deriveArgumentHint(this.protocolArgs()),
  );
  protected readonly testMissingRequired = computed(() =>
    findMissingRequiredArgs(
      { args: this.protocolArgs() },
      this.draft().testValues,
    ),
  );
  protected readonly unusedArgs = computed(() =>
    findUnusedArgs(this.draft().body, this.draft().args),
  );
  protected readonly unusedArgKeys = computed(
    () => new Set(this.unusedArgs().map((arg) => arg.key)),
  );

  protected placeholderToken(arg: EditablePromptArg): string {
    return `{{${arg.name.trim() || 'name'}}}`;
  }

  protected patchDraft(patch: Partial<PromptTabDraft>): void {
    this.promptTabs.updateDraft(this.tab().id, patch);
  }

  protected patchField(patch: Partial<PromptTabDraft>): void {
    this.patchDraft({ ...patch, dirty: true });
  }

  protected onScopeChange(event: Event): void {
    this.patchField({
      editingScope: this.onInputValue(event) as PromptTemplateScope,
    });
  }

  protected onImportSourceChange(event: Event): void {
    this.patchDraft({
      importSource: this.onInputValue(event) as PromptTemplateSource | 'auto',
    });
  }

  protected addArg(): void {
    const idx = this.draft().args.length + 1;
    this.patchField({
      args: [
        ...this.draft().args,
        {
          key: nextEditableArgKey(),
          name: `arg_${idx}`,
          label: `Argument ${idx}`,
          description: '',
          defaultValue: '',
          hasDefault: false,
          required: true,
          placeholder: '',
          variadic: false,
        },
      ],
    });
  }

  protected removeArg(key: string): void {
    this.patchField({
      args: this.draft().args.filter((a) => a.key !== key),
    });
  }

  protected moveArg(index: number, delta: -1 | 1): void {
    const prev = this.draft().args;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= prev.length) return;
    const copy = [...prev];
    const [item] = copy.splice(index, 1);
    if (item) copy.splice(nextIdx, 0, item);
    this.patchField({ args: copy });
  }

  protected updateArg(key: string, patch: Partial<EditablePromptArg>): void {
    this.patchField({
      args: this.draft().args.map((a) => {
        if (a.key !== key) return a;
        const merged = { ...a, ...patch };
        if (patch.hasDefault === true && a.required) {
          merged.required = false;
        }
        return merged;
      }),
    });
  }

  protected removeUnusedArgs(): void {
    const unused = this.unusedArgs();
    if (unused.length === 0) return;
    this.patchField({
      args: this.draft().args.filter((arg) => !this.unusedArgKeys().has(arg.key)),
    });
    this.error.set(null);
    this.notice.set(
      `Removed ${unused.length} unused argument${unused.length === 1 ? '' : 's'}: ${unused.map((a) => a.name || '(unnamed)').join(', ')}.`,
    );
  }

  protected syncArgs(): void {
    this.error.set(null);
    const result = syncEditableArgsFromBody(
      this.draft().body,
      this.draft().args,
    );
    if (result.found === 0) {
      const unused = this.unusedArgs();
      this.notice.set(
        unused.length > 0
          ? `No {{placeholders}} found in body. Unused argument${unused.length === 1 ? '' : 's'} recommended to delete: ${unused.map((a) => a.name || '(unnamed)').join(', ')}.`
          : 'No {{placeholders}} found in template body.',
      );
      return;
    }
    this.patchField({ body: result.body, args: result.args });
    const removedNotice =
      result.removed.length > 0
        ? ` Removed ${result.removed.length} unused: ${result.removed.map((a) => a.name || '(unnamed)').join(', ')}.`
        : '';
    this.notice.set(
      `Synced ${result.found} argument${result.found === 1 ? '' : 's'} from body.${removedNotice}`,
    );
  }

  protected async runNormalize(): Promise<void> {
    const raw = this.draft().importRaw.trim();
    if (!raw) {
      this.error.set('Paste Markdown into the editor first.');
      return;
    }
    this.normalizing.set(true);
    this.error.set(null);
    this.notice.set(null);
    try {
      const normalized = await this.store.parse({
        raw,
        name: this.draft().importName.trim() || undefined,
        source: this.draft().importSource,
        scope: this.draft().editingScope,
      });
      this.patchField({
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
      });
      this.notice.set(
        `Normalized from ${normalized.source} (${normalized.args.length} arg${normalized.args.length === 1 ? '' : 's'}).`,
      );
    } catch (err) {
      this.error.set(extractApiErrorMessage(err, 'Failed to normalize template'));
    } finally {
      this.normalizing.set(false);
    }
  }

  protected testValueFor(name: string): string {
    return this.draft().testValues[name] ?? '';
  }

  protected testPlaceholderFor(arg: EditablePromptArg): string {
    if (arg.placeholder.trim()) return arg.placeholder.trim();
    if (arg.hasDefault) {
      return arg.defaultValue === ''
        ? 'Blank default'
        : `Default: ${arg.defaultValue}`;
    }
    return arg.required ? 'Required' : 'Optional';
  }

  protected onTestValueInput(name: string, event: Event): void {
    this.patchDraft({
      testValues: { ...this.draft().testValues, [name]: this.onInputValue(event) },
    });
  }

  protected applyTestInlineArgs(): void {
    const raw = this.draft().testInlineArgs.trim();
    const withoutCmd = raw.replace(/^\/[\w./-]+\s*/, '');
    const mapped = mapInlineArgsToValues(
      { args: this.protocolArgs() },
      raw.startsWith('/') ? withoutCmd : raw,
    );
    this.patchDraft({ testValues: mapped });
  }

  protected resetTestValues(): void {
    this.patchDraft({ testInlineArgs: '', testValues: {} });
  }

  protected onArgInputTypeChange(key: string, event: Event): void {
    const inputType = this.onInputValue(event) as PromptTemplateArgInputType;
    this.updateArg(key, {
      inputType,
      ...(inputType === 'code' || inputType === 'textarea'
        ? { variadic: true }
        : {}),
    });
  }

  protected onInputValue(event: Event): string {
    return (
      event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    ).value;
  }

  protected onCheckbox(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }
}

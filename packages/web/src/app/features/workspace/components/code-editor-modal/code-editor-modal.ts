import {
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  ViewContainerRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
  type OutputEmitterRef,
  type Type,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  CODE_BLOCK_LANGUAGES,
  normalizeFenceLanguage,
  virtualPathForFence,
  type CodeBlockLanguageOption,
} from '@features/workspace/utils/code-block-languages';
import type { ComposerCodeBlock } from '@features/composer/utils/composer-code-blocks';
import { fileIconKind, type FileIconKind } from '@shared/utils/file-tree';
import { FileIcon } from '@shared/ui/file-icon/file-icon';
import {
  CODE_EDITOR_LOADER,
  type CodeEditorLoader,
} from './code-editor-loader';
import type { CodeEditorCursor } from './code-editor-surface';

export interface CodeEditorApplyEvent {
  readonly code: string;
  /** Defined only when the user changed the language selector. */
  readonly language?: string;
}

interface EditorSurfaceOutputs {
  readonly codeChange: OutputEmitterRef<string>;
  readonly cursorChange: OutputEmitterRef<CodeEditorCursor>;
  readonly applyShortcut: OutputEmitterRef<void>;
  focus?(): void;
}

interface EditorSurfaceInputs {
  readonly code: string;
  readonly language: string;
  readonly tabSize: number;
  readonly wrap: boolean;
}

type MountedEditorSurface = ComponentRef<unknown> & {
  instance: EditorSurfaceOutputs;
  setInput<K extends keyof EditorSurfaceInputs>(
    name: K,
    value: EditorSurfaceInputs[K],
  ): void;
};

/**
 * Modal code editor for fenced Markdown code blocks inside the chat composer.
 * Reuses the CodeMirror 6 stack lazily via `CODE_EDITOR_LOADER` (like
 * `FilePreview`) so users can indent with Tab, search, fold, and edit complex
 * snippets comfortably before syncing them back into the composer.
 */
@Component({
  selector: 'app-code-editor-modal',
  imports: [FormsModule, FileIcon],
  templateUrl: './code-editor-modal.html',
  styleUrl: './code-editor-modal.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown)': 'onDocumentKeydown($event)',
  },
})
export class CodeEditorModal {
  readonly block = input.required<ComposerCodeBlock>();
  readonly totalBlocks = input<number>(1);

  readonly apply = output<CodeEditorApplyEvent>();
  readonly dismiss = output<void>();

  private readonly loader = inject<CodeEditorLoader>(CODE_EDITOR_LOADER);
  private readonly editorHost = viewChild('editorHost', {
    read: ViewContainerRef,
  });

  protected readonly surfaceClass = signal<Type<unknown> | null>(null);
  protected readonly surfaceFailed = signal(false);

  protected readonly code = linkedSignal(() => this.block().code);
  private readonly initialLanguage = computed(() =>
    resolveFenceLanguageId(this.block().language),
  );
  protected readonly language = linkedSignal(() => this.initialLanguage());
  private readonly languageTouched = linkedSignal({
    source: () => this.block(),
    computation: () => false,
  });
  protected readonly tabSize = signal<2 | 4>(2);
  protected readonly wrap = signal(false);
  protected readonly cursor = linkedSignal({
    source: () => this.block(),
    computation: (): CodeEditorCursor => ({ line: 1, col: 1 }),
  });
  protected readonly confirmDiscard = linkedSignal({
    source: () => this.block(),
    computation: () => false,
  });

  private surfaceRef?: MountedEditorSurface;

  protected readonly modalTitle = computed(() => {
    const total = this.totalBlocks();
    const index = this.block().index;
    return total > 1 ? `Code Block #${index + 1}` : 'Code Block Editor';
  });

  protected readonly iconKind = computed<FileIconKind>(() =>
    fileIconKind(virtualPathForFence(this.language()), false),
  );

  protected readonly languageOptions = computed<readonly CodeBlockLanguageOption[]>(() => {
    const current = this.language().trim();
    if (
      !current ||
      CODE_BLOCK_LANGUAGES.some((opt) => opt.id === current)
    ) {
      return CODE_BLOCK_LANGUAGES;
    }
    return [
      { id: current, label: current, ext: current },
      ...CODE_BLOCK_LANGUAGES,
    ];
  });

  protected readonly dirty = computed(() => {
    const b = this.block();
    return (
      this.code() !== b.code ||
      this.language().trim() !== this.initialLanguage() ||
      (this.languageTouched() && this.language().trim() !== b.language.trim())
    );
  });

  protected readonly lineCount = computed(() => {
    const val = this.code();
    if (!val) return 0;
    return val.split('\n').length;
  });

  protected readonly charCount = computed(() => this.code().length);

  constructor() {
    void this.loadSurface();

    effect(() => {
      const host = this.editorHost();
      const cls = this.surfaceClass();
      if (!host || !cls) {
        if (this.surfaceRef) {
          this.surfaceRef.destroy();
          this.surfaceRef = undefined;
        }
        return;
      }
      if (!this.surfaceRef) {
        const ref = host.createComponent(cls) as MountedEditorSurface;
        ref.instance.codeChange.subscribe((next) => {
          this.code.set(next);
          if (this.confirmDiscard()) {
            this.confirmDiscard.set(false);
          }
        });
        ref.instance.cursorChange.subscribe((pos) => {
          this.cursor.set(pos);
        });
        ref.instance.applyShortcut.subscribe(() => {
          this.commit();
        });
        this.surfaceRef = ref;
      }
      this.syncInputs();
    });

    effect(() => {
      this.code();
      this.language();
      this.tabSize();
      this.wrap();
      untracked(() => this.syncInputs());
    });
  }

  protected async loadSurface(): Promise<void> {
    this.surfaceFailed.set(false);
    try {
      const cls = await this.loader();
      this.surfaceClass.set(cls);
    } catch {
      this.surfaceFailed.set(true);
    }
  }

  protected onLanguageChange(value: string): void {
    this.language.set(value);
    this.languageTouched.set(true);
    if (this.confirmDiscard()) {
      this.confirmDiscard.set(false);
    }
  }

  protected toggleTabSize(): void {
    this.tabSize.update((size) => (size === 2 ? 4 : 2));
  }

  protected toggleWrap(): void {
    this.wrap.update((value) => !value);
  }

  protected onFallbackInput(event: Event): void {
    const ta = event.target as HTMLTextAreaElement | null;
    if (!ta) return;
    this.code.set(ta.value);
    if (this.confirmDiscard()) {
      this.confirmDiscard.set(false);
    }
  }

  protected onFallbackKeydown(event: KeyboardEvent): void {
    if (event.key === 'Tab') {
      event.preventDefault();
      const ta = event.target as HTMLTextAreaElement;
      const indent = ' '.repeat(this.tabSize());
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const next = ta.value.slice(0, start) + indent + ta.value.slice(end);
      ta.value = next;
      ta.setSelectionRange(start + indent.length, start + indent.length);
      this.code.set(next);
      return;
    }
    if (
      (event.key === 'Enter' || event.key.toLowerCase() === 's') &&
      (event.ctrlKey || event.metaKey)
    ) {
      event.preventDefault();
      this.commit();
    }
  }

  protected requestClose(): void {
    if (this.dirty() && !this.confirmDiscard()) {
      this.confirmDiscard.set(true);
      return;
    }
    this.dismiss.emit();
  }

  protected keepEditing(): void {
    this.confirmDiscard.set(false);
    this.surfaceRef?.instance.focus?.();
  }

  protected forceDiscard(): void {
    this.confirmDiscard.set(false);
    this.dismiss.emit();
  }

  protected commit(): void {
    this.confirmDiscard.set(false);
    const nextLang = this.language().trim();
    const shouldUpdateLanguage =
      this.languageTouched() || nextLang !== this.initialLanguage();
    this.apply.emit({
      code: this.code(),
      language: shouldUpdateLanguage ? nextLang : undefined,
    });
  }

  protected onDocumentKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      // Let CodeMirror's own search panel consume Escape first if it is open.
      const target = event.target as HTMLElement | null;
      if (target?.closest('.cm-search')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.requestClose();
      return;
    }
    if (
      (event.key === 'Enter' || event.key.toLowerCase() === 's') &&
      (event.ctrlKey || event.metaKey)
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.commit();
    }
  }

  private syncInputs(): void {
    const ref = this.surfaceRef;
    if (!ref) return;
    ref.setInput('code', this.code());
    ref.setInput('language', this.language());
    ref.setInput('tabSize', this.tabSize());
    ref.setInput('wrap', this.wrap());
  }
}

function resolveFenceLanguageId(rawLanguage: string): string {
  const rawLang = rawLanguage.trim();
  const normalized = normalizeFenceLanguage(rawLang);
  const match = CODE_BLOCK_LANGUAGES.find(
    (opt) => opt.id === rawLang || opt.id === normalized,
  );
  return match ? match.id : rawLang;
}

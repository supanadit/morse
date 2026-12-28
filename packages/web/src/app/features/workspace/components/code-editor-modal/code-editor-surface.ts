import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  ViewEncapsulation,
  afterNextRender,
  effect,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { Compartment, EditorState } from '@codemirror/state';
import { indentUnit, type LanguageSupport } from '@codemirror/language';
import { EditorView, placeholder } from '@codemirror/view';
import { buildEditableCodeExtensions } from '@features/workspace/components/code-viewer/code-viewer-extensions';
import { loadLanguageByFence } from '@features/workspace/components/code-viewer/code-viewer-languages';
import { templatePlaceholderHighlight } from './template-highlight';

export interface CodeEditorCursor {
  readonly line: number;
  readonly col: number;
}

/**
 * Lazy-loaded editable CodeMirror 6 surface used inside `CodeEditorModal`.
 * Shares the same syntax theme, language loaders, indent guides, rainbow
 * brackets, and sticky scroll as `CodeViewer`, with full Tab indentation,
 * auto-indent, bracket matching, search, and undo/redo.
 */
@Component({
  selector: 'app-code-editor-surface',
  template: `<div #host class="ce-host"></div>`,
  styleUrl: './code-editor-surface.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  host: {
    '[style.--ce-tab-size]': 'tabSize()',
  },
})
export class CodeEditorSurface {
  readonly code = input.required<string>();
  readonly language = input<string>('');
  readonly tabSize = input<number>(2);
  readonly wrap = input<boolean>(false);
  readonly readOnly = input<boolean>(false);
  readonly autoFocus = input<boolean>(true);
  readonly highlightTemplateVars = input<boolean>(false);
  readonly placeholderText = input<string>(
    'Write or paste code here… (Tab indents, Ctrl+Enter applies)',
  );

  readonly codeChange = output<string>();
  readonly cursorChange = output<CodeEditorCursor>();
  readonly applyShortcut = output<void>();

  private readonly hostRef = viewChild<ElementRef<HTMLElement>>('host');

  private readonly languageCompartment = new Compartment();
  private readonly tabSizeCompartment = new Compartment();
  private readonly wrapCompartment = new Compartment();
  private readonly readOnlyCompartment = new Compartment();
  private readonly templateHighlightCompartment = new Compartment();

  private view?: EditorView;
  private loadedLang?: string;
  private grammar: LanguageSupport | null = null;
  private lastEmittedCode?: string;

  constructor() {
    afterNextRender(() => this.mount());

    effect(() => {
      const code = this.code();
      untracked(() => this.syncExternalCode(code));
    });

    effect(() => {
      const lang = this.language();
      untracked(() => void this.applyLanguage(lang));
    });

    effect(() => {
      const size = Math.max(1, this.tabSize());
      untracked(() => this.applyTabSize(size));
    });

    effect(() => {
      const wrap = this.wrap();
      untracked(() => this.applyWrap(wrap));
    });

    effect(() => {
      const readOnly = this.readOnly();
      untracked(() => this.applyReadOnly(readOnly));
    });

    effect(() => {
      const highlight = this.highlightTemplateVars();
      untracked(() => this.applyTemplateHighlight(highlight));
    });

    inject(DestroyRef).onDestroy(() => {
      this.view?.destroy();
      this.view = undefined;
    });
  }

  focus(): void {
    this.view?.focus();
  }

  private mount(): void {
    const parent = this.hostRef()?.nativeElement;
    if (!parent || this.view) return;

    const initialCode = this.code();
    const initialTabSize = Math.max(1, this.tabSize());
    const initialWrap = this.wrap();
    this.lastEmittedCode = initialCode;

    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initialCode,
        extensions: [
          buildEditableCodeExtensions({
            tabSize: initialTabSize,
            wrap: false,
            sticky: true,
            onApply: () => {
              this.applyShortcut.emit();
              return true;
            },
          }),
          placeholder(this.placeholderText()),
          this.languageCompartment.of(this.grammar ?? []),
          this.tabSizeCompartment.of([
            EditorState.tabSize.of(initialTabSize),
            indentUnit.of(' '.repeat(initialTabSize)),
          ]),
          this.wrapCompartment.of(initialWrap ? EditorView.lineWrapping : []),
          this.readOnlyCompartment.of([
            EditorState.readOnly.of(this.readOnly()),
            EditorView.editable.of(!this.readOnly()),
          ]),
          this.templateHighlightCompartment.of(
            this.highlightTemplateVars() ? templatePlaceholderHighlight : [],
          ),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const next = update.state.doc.toString();
              if (next !== this.lastEmittedCode) {
                this.lastEmittedCode = next;
                this.codeChange.emit(next);
              }
            }
            if (update.docChanged || update.selectionSet) {
              this.emitCursor(update.state);
            }
          }),
        ],
      }),
    });

    this.emitCursor(this.view.state);
    if (this.autoFocus()) {
      this.view.focus();
    }
  }

  private syncExternalCode(code: string): void {
    if (!this.view || code === this.lastEmittedCode) return;
    if (this.view.state.doc.toString() === code) return;
    this.lastEmittedCode = code;
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: code },
    });
  }

  private async applyLanguage(lang: string): Promise<void> {
    if (this.loadedLang === lang) return;
    this.loadedLang = lang;
    this.grammar = null;
    const grammar = await loadLanguageByFence(lang);
    if (this.loadedLang !== lang) return;
    this.grammar = grammar;
    this.view?.dispatch({
      effects: this.languageCompartment.reconfigure(grammar ?? []),
    });
  }

  private applyTabSize(size: number): void {
    this.view?.dispatch({
      effects: this.tabSizeCompartment.reconfigure([
        EditorState.tabSize.of(size),
        indentUnit.of(' '.repeat(size)),
      ]),
    });
  }

  private applyWrap(wrap: boolean): void {
    this.view?.dispatch({
      effects: this.wrapCompartment.reconfigure(
        wrap ? EditorView.lineWrapping : [],
      ),
    });
  }

  private applyReadOnly(readOnly: boolean): void {
    this.view?.dispatch({
      effects: this.readOnlyCompartment.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }

  private applyTemplateHighlight(enabled: boolean): void {
    this.view?.dispatch({
      effects: this.templateHighlightCompartment.reconfigure(
        enabled ? templatePlaceholderHighlight : [],
      ),
    });
  }

  private emitCursor(state: EditorState): void {
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    this.cursorChange.emit({
      line: line.number,
      col: head - line.from + 1,
    });
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { CodeBlockModalService } from '@features/workspace/services/code-block-modal.service';
import { renderMarkdown } from '@shared/utils/markdown';
import {
  placePopover,
  type PopoverAnchor,
  type PopoverSize,
} from '@shared/utils/popover-placement';
import { MarkdownEditor } from '@features/composer/components/markdown-editor/markdown-editor';

export interface AnnotationTarget {
  readonly path: string;
  readonly range?: string;
}

type EditorTab = 'write' | 'preview';

const PREFERRED_SIZE: PopoverSize = { width: 460, height: 290 };

/**
 * Anchored Markdown popover editor for annotating a pinned code range.
 * Reuses `MarkdownEditor` (the exact same live-highlighted editor & Code Block
 * modal stack as `ChatComposer`) alongside a rendered Markdown Preview tab.
 */
@Component({
  selector: 'app-pin-annotation',
  imports: [MarkdownEditor],
  templateUrl: './pin-annotation.html',
  styleUrl: './pin-annotation.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:pointerdown)': 'onOutsidePointer($event)',
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class PinAnnotation {
  readonly anchor = input.required<PopoverAnchor>();
  readonly target = input.required<AnnotationTarget>();
  readonly note = input<string>('');

  readonly save = output<string>();
  readonly dismiss = output<void>();

  private readonly codeBlockModal = inject(CodeBlockModalService);

  private readonly card = viewChild<ElementRef<HTMLElement>>('card');
  private readonly editorRef = viewChild(MarkdownEditor);
  private readonly measured = signal<PopoverSize>(PREFERRED_SIZE);
  private readonly typed = signal<string | null>(null);
  private observer?: ResizeObserver;

  protected readonly tab = signal<EditorTab>('write');
  protected readonly draft = computed(() => this.typed() ?? this.note());
  protected readonly previewHtml = computed(() => renderMarkdown(this.draft()));
  protected readonly spot = computed(() =>
    placePopover(this.anchor(), this.measured(), {
      width: typeof window === 'undefined' ? 1024 : window.innerWidth,
      height: typeof window === 'undefined' ? 768 : window.innerHeight,
    }),
  );

  constructor() {
    afterNextRender(() => {
      this.measure();
      this.editorRef()?.focus();
      const el = this.card()?.nativeElement;
      if (el && typeof ResizeObserver !== 'undefined') {
        this.observer = new ResizeObserver(() => this.measure());
        this.observer.observe(el);
      }
    });
    inject(DestroyRef).onDestroy(() => this.observer?.disconnect());
  }

  protected onOutsidePointer(event: PointerEvent): void {
    if (this.codeBlockModal.isOpen()) {
      return;
    }
    const el = this.card()?.nativeElement;
    const node = event.target;
    if (!el || !(node instanceof Node) || el.contains(node)) {
      return;
    }
    this.dismiss.emit();
  }

  protected onEscape(): void {
    if (this.codeBlockModal.isOpen()) {
      return;
    }
    this.dismiss.emit();
  }

  protected onValueChange(value: string): void {
    this.typed.set(value);
  }

  protected onKeydown(event: KeyboardEvent): void {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key === 'Enter') {
      event.preventDefault();
      this.commit();
      return;
    }
    if (!mod) return;
    switch (event.key.toLowerCase()) {
      case 'b':
        event.preventDefault();
        this.editorRef()?.wrapSelection('**', '**', 'bold');
        break;
      case 'i':
        event.preventDefault();
        this.editorRef()?.wrapSelection('*', '*', 'italic');
        break;
      case 'e':
        event.preventDefault();
        this.editorRef()?.wrapSelection('`', '`', 'code');
        break;
      case 'k':
        event.preventDefault();
        this.editorRef()?.wrapSelection('[', '](https://)', 'link');
        break;
    }
  }

  protected setTab(tab: EditorTab): void {
    this.tab.set(tab);
    if (tab === 'write') {
      setTimeout(() => this.editorRef()?.focus(), 0);
    }
  }

  protected applyFormat(kind: 'bold' | 'italic' | 'code' | 'list'): void {
    const run = () => {
      if (kind === 'bold') {
        this.editorRef()?.wrapSelection('**', '**', 'bold');
      } else if (kind === 'italic') {
        this.editorRef()?.wrapSelection('*', '*', 'italic');
      } else if (kind === 'code') {
        this.editorRef()?.wrapSelection('`', '`', 'code');
      } else {
        this.editorRef()?.prefixSelectedLines('- ');
      }
    };
    if (this.tab() !== 'write') {
      this.tab.set('write');
      setTimeout(run, 0);
      return;
    }
    run();
  }

  protected commit(): void {
    this.save.emit(this.draft());
  }

  protected clear(): void {
    this.typed.set('');
    this.save.emit('');
  }

  private measure(): void {
    const el = this.card()?.nativeElement;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const next = {
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    const current = untracked(() => this.measured());
    if (next.width !== current.width || next.height !== current.height) {
      this.measured.set(next);
    }
  }
}

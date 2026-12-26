import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import { CodeBlockModalService } from '@features/workspace/services/code-block-modal.service';
import {
  fenceLanguageLabel,
  virtualPathForFence,
} from '@features/workspace/utils/code-block-languages';
import {
  findCodeBlockAtOffset,
  parseComposerCodeBlocks,
  replaceComposerCodeBlock,
  type ComposerCodeBlock,
} from '@features/composer/utils/composer-code-blocks';
import { highlightComposerMarkdown } from '@features/composer/utils/composer-markdown';
import { fileIconKind, type FileIconKind } from '@shared/utils/file-tree';
import { FileIcon } from '@shared/ui/file-icon/file-icon';

interface CodeBlockLens {
  readonly block: ComposerCodeBlock;
  readonly blockTop: number;
  readonly blockBottom: number;
  readonly chipTop: number;
  readonly chipHeight: number;
  readonly visible: boolean;
  readonly langLabel: string;
  readonly iconKind: FileIconKind;
}

/**
 * Reusable live-highlighted Markdown editor surface shared by `ChatComposer`
 * and `PinAnnotation`.
 *
 * Provides metric-preserving real-time Markdown syntax highlighting, rounded
 * code-block backdrop cards, sticky-bounded VS Code CodeLens chips (`Edit <lang>`)
 * that launch the shared lazy CodeMirror 6 modal via `CodeBlockModalService`,
 * `Ctrl+Shift+E` shortcut, IME composition safety, and optional auto-grow sizing.
 */
@Component({
  selector: 'app-markdown-editor',
  imports: [FormsModule, FileIcon],
  templateUrl: './markdown-editor.html',
  styleUrl: './markdown-editor.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.fill]': '!autoGrow() && heightPx() === null',
  },
})
export class MarkdownEditor {
  private readonly sanitizer = inject(DomSanitizer);
  private readonly codeBlockModal = inject(CodeBlockModalService);
  private readonly destroyRef = inject(DestroyRef);
  private destroyed = false;

  private readonly surfaceRef =
    viewChild<ElementRef<HTMLDivElement>>('surfaceEl');
  private readonly mirrorRef =
    viewChild<ElementRef<HTMLDivElement>>('mirrorEl');
  private readonly textareaRef =
    viewChild<ElementRef<HTMLTextAreaElement>>('textareaEl');

  readonly value = input<string>('');
  readonly placeholder = input<string>('');
  readonly disabled = input<boolean>(false);
  readonly inputClass = input<string>('');
  readonly heightPx = input<number | null>(null);
  readonly autoGrow = input<boolean>(true);
  readonly minHeight = input<number>(48);
  readonly maxHeight = input<number>(220);
  readonly fontSizePx = input<number>(13);
  readonly padding = input<string>('4px 6px');

  readonly valueChange = output<string>();
  readonly editorKeydown = output<KeyboardEvent>();
  readonly editorPaste = output<ClipboardEvent>();
  readonly composingChange = output<boolean>();
  readonly caretChange = output<number>();

  protected readonly composing = signal(false);
  protected readonly autoHeight = linkedSignal(() => this.minHeight());
  protected readonly scrollTop = signal(0);
  protected readonly codeBlockLenses = signal<readonly CodeBlockLens[]>([]);

  protected readonly codeBlocks = computed<readonly ComposerCodeBlock[]>(() =>
    parseComposerCodeBlocks(this.value()),
  );

  protected readonly highlightedHtml = computed<SafeHtml>(() =>
    this.sanitizer.bypassSecurityTrustHtml(
      highlightComposerMarkdown(this.value()),
    ),
  );

  protected readonly resolvedHeightPx = computed<number | null>(() => {
    const explicit = this.heightPx();
    if (explicit !== null) return explicit;
    if (!this.autoGrow()) return null;
    return this.autoHeight();
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
    });

    effect((onCleanup) => {
      const surface = this.surfaceRef()?.nativeElement;
      if (!surface || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => this.measureCodeBlockLenses());
      observer.observe(surface);
      onCleanup(() => observer.disconnect());
    });

    effect(() => {
      this.value();
      this.codeBlocks();
      this.heightPx();
      this.autoGrow();
      untracked(() => {
        this.measureCodeBlockLenses();
        const settle = () => {
          this.recomputeAutoHeight();
          this.syncMirrorScroll();
          this.measureCodeBlockLenses();
        };
        queueMicrotask(settle);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(settle);
        }
      });
    });
  }

  focus(): void {
    queueMicrotask(() => {
      this.textareaRef()?.nativeElement.focus();
    });
  }

  focusEnd(): void {
    queueMicrotask(() => {
      const ta = this.textareaRef()?.nativeElement;
      if (!ta) return;
      ta.focus();
      const len = ta.value.length;
      ta.setSelectionRange(len, len);
      this.syncMirrorScroll();
    });
  }

  setSelection(start: number, end = start): void {
    queueMicrotask(() => {
      const ta = this.textareaRef()?.nativeElement;
      if (!ta) return;
      ta.focus();
      const max = ta.value.length;
      ta.setSelectionRange(
        Math.max(0, Math.min(max, start)),
        Math.max(0, Math.min(max, end)),
      );
      this.syncMirrorScroll();
    });
  }

  currentHeight(): number {
    const ta = this.textareaRef()?.nativeElement;
    if (ta && ta.clientHeight > 0) {
      return Math.max(this.minHeight(), ta.clientHeight);
    }
    return this.resolvedHeightPx() ?? this.minHeight();
  }

  recomputeAutoHeight(): void {
    if (!this.autoGrow() || this.heightPx() !== null) return;
    const ta = this.textareaRef()?.nativeElement;
    if (!ta) return;
    const prevScrollTop = ta.scrollTop;
    ta.style.height = '0px';
    const measured = ta.scrollHeight;
    ta.style.height = '';
    const next = Math.min(
      this.maxHeight(),
      Math.max(this.minHeight(), measured),
    );
    this.autoHeight.set(next);
    ta.scrollTop = prevScrollTop;
  }

  resetAutoHeight(): void {
    this.autoHeight.set(this.minHeight());
  }

  syncLayout(): void {
    this.recomputeAutoHeight();
    this.syncMirrorScroll();
    this.measureCodeBlockLenses();
  }

  caretOffset(): number {
    const ta = this.textareaRef()?.nativeElement;
    return ta ? ta.selectionStart : this.value().length;
  }

  replaceRange(start: number, end: number, replacement: string): void {
    const raw = this.value();
    const safeStart = Math.max(0, Math.min(raw.length, start));
    const safeEnd = Math.max(safeStart, Math.min(raw.length, end));
    const next = raw.slice(0, safeStart) + replacement + raw.slice(safeEnd);
    const caret = safeStart + replacement.length;
    this.applyProgrammaticEdit(next, caret, caret);
  }

  insertTextAtCursor(token: string): void {
    const raw = this.value();
    const ta = this.textareaRef()?.nativeElement;
    const start = ta ? ta.selectionStart : raw.length;
    const end = ta ? ta.selectionEnd : raw.length;
    const before = raw.slice(0, start);
    const after = raw.slice(end);
    const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
    const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
    const inserted = `${needsLeadingSpace ? ' ' : ''}${token}${needsTrailingSpace ? ' ' : ''}`;
    const next = before + inserted + after;
    const caret = before.length + inserted.length;
    this.applyProgrammaticEdit(next, caret, caret);
  }

  wrapSelection(open: string, close: string, placeholderText: string): void {
    const ta = this.textareaRef()?.nativeElement;
    if (!ta) return;
    const raw = this.value();
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const selected = raw.slice(start, end) || placeholderText;
    const next = raw.slice(0, start) + open + selected + close + raw.slice(end);
    const nextStart = start + open.length;
    this.applyProgrammaticEdit(next, nextStart, nextStart + selected.length);
  }

  prefixSelectedLines(marker: string): void {
    const ta = this.textareaRef()?.nativeElement;
    if (!ta) return;
    const raw = this.value();
    const selStart = ta.selectionStart;
    const selEnd = ta.selectionEnd;
    const lineStart = raw.lastIndexOf('\n', Math.max(0, selStart - 1)) + 1;
    const lineEndIdx = raw.indexOf('\n', selEnd);
    const stop = lineEndIdx === -1 ? raw.length : lineEndIdx;
    const prefixed = raw
      .slice(lineStart, stop)
      .split('\n')
      .map((line) => `${marker}${line}`)
      .join('\n');
    const next = raw.slice(0, lineStart) + prefixed + raw.slice(stop);
    this.applyProgrammaticEdit(next, lineStart, lineStart + prefixed.length);
  }

  protected onModelChange(next: string): void {
    this.valueChange.emit(next);
    this.recomputeAutoHeight();
    queueMicrotask(() => {
      this.syncMirrorScroll();
      this.measureCodeBlockLenses();
      this.emitCaret();
    });
  }

  protected emitCaret(): void {
    if (this.destroyed) return;
    const ta = this.textareaRef()?.nativeElement;
    if (ta) {
      this.caretChange.emit(ta.selectionStart);
    }
  }

  protected onCompositionStart(): void {
    this.composing.set(true);
    this.composingChange.emit(true);
  }

  protected onCompositionEnd(): void {
    this.composing.set(false);
    this.composingChange.emit(false);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (this.composing()) return;
    if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      event.key.toLowerCase() === 'e'
    ) {
      const blocks = this.codeBlocks();
      if (blocks.length > 0) {
        const ta = this.textareaRef()?.nativeElement;
        const caret = ta?.selectionStart ?? 0;
        const target = findCodeBlockAtOffset(blocks, caret) ?? blocks[0];
        if (target) {
          event.preventDefault();
          event.stopPropagation();
          this.openCodeBlock(target);
          return;
        }
      }
    }
    this.editorKeydown.emit(event);
  }

  protected syncMirrorScroll(): void {
    const ta = this.textareaRef()?.nativeElement;
    const mirror = this.mirrorRef()?.nativeElement;
    if (!ta || !mirror) return;
    mirror.scrollTop = ta.scrollTop;
    mirror.scrollLeft = ta.scrollLeft;
    if (this.scrollTop() !== ta.scrollTop) {
      this.scrollTop.set(ta.scrollTop);
    }
    this.updateLensPositions();
  }

  protected openCodeBlock(block: ComposerCodeBlock): void {
    this.codeBlockModal.open({
      block,
      totalBlocks: this.codeBlocks().length,
      onApply: ({ code, language }) => {
        const current = this.value();
        const updated = replaceComposerCodeBlock(current, block, code, language);
        const caretOffset =
          block.startOffset +
          (updated.length - current.length) +
          (block.endOffset - block.startOffset);
        this.applyProgrammaticEdit(updated, caretOffset, caretOffset);
      },
      onClose: () => {
        this.focus();
      },
    });
  }

  private applyProgrammaticEdit(
    next: string,
    selectionStart: number,
    selectionEnd: number,
  ): void {
    this.valueChange.emit(next);
    const settle = () => {
      const ta = this.textareaRef()?.nativeElement;
      if (ta && ta.value !== next) {
        ta.value = next;
      }
      this.recomputeAutoHeight();
      if (ta && !this.destroyed) {
        ta.focus();
        const max = next.length;
        ta.setSelectionRange(
          Math.max(0, Math.min(max, selectionStart)),
          Math.max(0, Math.min(max, selectionEnd)),
        );
        this.caretChange.emit(Math.max(0, Math.min(max, selectionEnd)));
      }
      this.syncMirrorScroll();
      this.measureCodeBlockLenses();
    };
    queueMicrotask(settle);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(settle);
    }
  }

  private measureCodeBlockLenses(): void {
    const blocks = this.codeBlocks();
    if (blocks.length === 0) {
      if (this.codeBlockLenses().length > 0) {
        this.codeBlockLenses.set([]);
      }
      return;
    }
    const mirror = this.mirrorRef()?.nativeElement;
    const ta = this.textareaRef()?.nativeElement;
    const currentScrollTop = ta?.scrollTop ?? this.scrollTop();
    const viewportHeight =
      ta?.clientHeight || this.resolvedHeightPx() || this.minHeight();

    const openNodes = new Map<number, HTMLElement>();
    const closeNodes = new Map<number, HTMLElement>();
    if (mirror) {
      for (const el of mirror.querySelectorAll<HTMLElement>(
        '[data-code-block-index]',
      )) {
        const idx = Number.parseInt(el.dataset['codeBlockIndex'] ?? '', 10);
        if (Number.isFinite(idx)) {
          openNodes.set(idx, el);
        }
      }
      for (const el of mirror.querySelectorAll<HTMLElement>(
        '[data-code-block-close]',
      )) {
        const idx = Number.parseInt(el.dataset['codeBlockClose'] ?? '', 10);
        if (Number.isFinite(idx)) {
          closeNodes.set(idx, el);
        }
      }
    }

    const fallbackLineHeight = Math.round(this.fontSizePx() * 1.5);
    const lenses: CodeBlockLens[] = blocks.map((block) => {
      const openEl = openNodes.get(block.index);
      const closeEl = closeNodes.get(block.index);
      const measuredOpenH = openEl?.offsetHeight ?? 0;
      const measuredCloseH = closeEl?.offsetHeight ?? 0;
      const lineHeight =
        measuredOpenH > 0 ? measuredOpenH : fallbackLineHeight;
      const blockTop =
        openEl && measuredOpenH > 0
          ? Math.max(0, openEl.offsetTop - 2)
          : 4 + block.openLineIndex * fallbackLineHeight;
      const blockBottom =
        closeEl && measuredCloseH > 0
          ? closeEl.offsetTop + measuredCloseH + 2
          : 4 + (block.closeLineIndex + 1) * fallbackLineHeight;
      const chipHeight = Math.max(18, Math.min(22, lineHeight + 2));
      const { chipTop, visible } = computeStickyChipPosition(
        blockTop,
        blockBottom,
        chipHeight,
        currentScrollTop,
        viewportHeight,
      );
      return {
        block,
        blockTop,
        blockBottom,
        chipTop,
        chipHeight,
        visible,
        langLabel: fenceLanguageLabel(block.language),
        iconKind: fileIconKind(virtualPathForFence(block.language), false),
      };
    });
    this.codeBlockLenses.set(lenses);
  }

  private updateLensPositions(): void {
    const current = this.codeBlockLenses();
    if (current.length === 0) return;
    const ta = this.textareaRef()?.nativeElement;
    const currentScrollTop = ta?.scrollTop ?? this.scrollTop();
    const viewportHeight =
      ta?.clientHeight || this.resolvedHeightPx() || this.minHeight();
    let changed = false;
    const next = current.map((lens) => {
      const pos = computeStickyChipPosition(
        lens.blockTop,
        lens.blockBottom,
        lens.chipHeight,
        currentScrollTop,
        viewportHeight,
      );
      if (pos.chipTop === lens.chipTop && pos.visible === lens.visible) {
        return lens;
      }
      changed = true;
      return { ...lens, chipTop: pos.chipTop, visible: pos.visible };
    });
    if (changed) {
      this.codeBlockLenses.set(next);
    }
  }
}

function computeStickyChipPosition(
  blockTop: number,
  blockBottom: number,
  chipHeight: number,
  scrollTop: number,
  viewportHeight: number,
): { chipTop: number; visible: boolean } {
  const minTop = blockTop - scrollTop;
  const maxTop = Math.max(minTop, blockBottom - scrollTop - chipHeight);
  const visible = blockBottom - scrollTop > 4 && minTop < viewportHeight - 4;
  const chipTop = Math.max(minTop, Math.min(maxTop, 4));
  return { chipTop, visible };
}

import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  HostListener,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { renderMarkdown } from '../../utils/markdown';
import {
  placePopover,
  type PopoverAnchor,
  type PopoverSize,
} from '../../utils/popover-placement';

export interface AnnotationTarget {
  readonly path: string;
  readonly range?: string;
}

type EditorTab = 'write' | 'preview';

const PREFERRED_SIZE: PopoverSize = { width: 460, height: 290 };

/**
 * Anchored Markdown popover editor for annotating a pinned code range.
 * Keeps Write and Preview as separate surfaces so selection and layout stay rock-solid.
 */
@Component({
  selector: 'app-pin-annotation',
  standalone: true,
  templateUrl: './pin-annotation.html',
  styleUrl: './pin-annotation.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PinAnnotation {
  readonly anchor = input.required<PopoverAnchor>();
  readonly target = input.required<AnnotationTarget>();
  readonly note = input<string>('');

  readonly save = output<string>();
  readonly dismiss = output<void>();

  private readonly card = viewChild<ElementRef<HTMLElement>>('card');
  private readonly textarea = viewChild<ElementRef<HTMLTextAreaElement>>('editor');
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
      this.textarea()?.nativeElement.focus();
      const el = this.card()?.nativeElement;
      if (el && typeof ResizeObserver !== 'undefined') {
        this.observer = new ResizeObserver(() => this.measure());
        this.observer.observe(el);
      }
    });
    inject(DestroyRef).onDestroy(() => this.observer?.disconnect());
  }

  @HostListener('document:pointerdown', ['$event'])
  protected onOutsidePointer(event: PointerEvent): void {
    const el = this.card()?.nativeElement;
    const node = event.target;
    if (!el || !(node instanceof Node) || el.contains(node)) {
      return;
    }
    this.dismiss.emit();
  }

  @HostListener('document:keydown.escape')
  protected onEscape(): void {
    this.dismiss.emit();
  }

  protected onInput(event: Event): void {
    const value = (event.target as HTMLTextAreaElement).value;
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
        this.wrap('**', '**', 'bold');
        break;
      case 'i':
        event.preventDefault();
        this.wrap('*', '*', 'italic');
        break;
      case 'e':
        event.preventDefault();
        this.wrap('`', '`', 'code');
        break;
      case 'k':
        event.preventDefault();
        this.wrap('[', '](https://)', 'link');
        break;
    }
  }

  protected setTab(tab: EditorTab): void {
    this.tab.set(tab);
    if (tab === 'write') {
      setTimeout(() => this.textarea()?.nativeElement.focus(), 0);
    }
  }

  protected applyFormat(kind: 'bold' | 'italic' | 'code' | 'list'): void {
    if (this.tab() !== 'write') {
      this.tab.set('write');
    }
    if (kind === 'bold') this.wrap('**', '**', 'bold');
    else if (kind === 'italic') this.wrap('*', '*', 'italic');
    else if (kind === 'code') this.wrap('`', '`', 'code');
    else this.prefixLines('- ');
  }

  protected commit(): void {
    this.save.emit(this.draft());
  }

  protected clear(): void {
    this.typed.set('');
    this.save.emit('');
  }

  private wrap(open: string, close: string, placeholder: string): void {
    const area = this.textarea()?.nativeElement;
    if (!area) return;
    const { value, selectionStart, selectionEnd } = area;
    const selected = value.slice(selectionStart, selectionEnd) || placeholder;
    const next =
      value.slice(0, selectionStart) +
      open +
      selected +
      close +
      value.slice(selectionEnd);
    const start = selectionStart + open.length;
    this.applyText(area, next, start, start + selected.length);
  }

  private prefixLines(marker: string): void {
    const area = this.textarea()?.nativeElement;
    if (!area) return;
    const { value, selectionStart, selectionEnd } = area;
    const start = value.lastIndexOf('\n', Math.max(0, selectionStart - 1)) + 1;
    const lineEnd = value.indexOf('\n', selectionEnd);
    const stop = lineEnd === -1 ? value.length : lineEnd;
    const prefixed = value
      .slice(start, stop)
      .split('\n')
      .map((line) => `${marker}${line}`)
      .join('\n');
    const next = value.slice(0, start) + prefixed + value.slice(stop);
    this.applyText(area, next, start, start + prefixed.length);
  }

  private applyText(
    area: HTMLTextAreaElement,
    next: string,
    start: number,
    end: number,
  ): void {
    area.value = next;
    this.typed.set(next);
    area.focus();
    area.selectionStart = start;
    area.selectionEnd = end;
  }

  private measure(): void {
    const el = this.card()?.nativeElement;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const next = { width: Math.round(rect.width), height: Math.round(rect.height) };
    const current = untracked(() => this.measured());
    if (next.width !== current.width || next.height !== current.height) {
      this.measured.set(next);
    }
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  afterNextRender,
  computed,
  input,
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

const PREFERRED_SIZE: PopoverSize = { width: 340, height: 160 };

/**
 * Read-only floating Markdown preview card shown when hovering a pinned note chip.
 */
@Component({
  selector: 'app-note-hover',
  standalone: true,
  templateUrl: './note-hover.html',
  styleUrl: './note-hover.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NoteHover {
  readonly anchor = input.required<PopoverAnchor>();
  readonly note = input.required<string>();

  private readonly card = viewChild<ElementRef<HTMLElement>>('card');
  private readonly measured = signal<PopoverSize>(PREFERRED_SIZE);

  protected readonly html = computed(() => renderMarkdown(this.note()));
  protected readonly spot = computed(() =>
    placePopover(this.anchor(), this.measured(), {
      width: typeof window === 'undefined' ? 1024 : window.innerWidth,
      height: typeof window === 'undefined' ? 768 : window.innerHeight,
    }),
  );

  constructor() {
    afterNextRender(() => {
      const el = this.card()?.nativeElement;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const next = { width: Math.round(rect.width), height: Math.round(rect.height) };
      const current = untracked(() => this.measured());
      if (next.width !== current.width || next.height !== current.height) {
        this.measured.set(next);
      }
    });
  }
}

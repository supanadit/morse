import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  effect,
  input,
  output,
  viewChild,
} from '@angular/core';
import { fileIconKind, type FileIconKind } from '@shared/utils/file-tree';
import {
  highlightMentionText,
  type HighlightSegment,
  type MentionEntry,
} from '@features/composer/utils/mention-picker';
import { FileIcon } from '@shared/ui/file-icon/file-icon';

/**
 * Presentational `@mention` workspace file & directory picker overlay.
 *
 * Mirrors the keyboard-friendly UX of Pi, OpenCode, and legacy Morse: the
 * parent composer retains editor focus and keyboard navigation (`↑`/`↓`,
 * `Enter`, `Tab` to drill into folders, `Shift+Enter` to quote a line range,
 * `Esc` to close), while this component renders ranked candidates and keeps
 * the active row scrolled into view.
 */
@Component({
  selector: 'app-mention-picker',
  imports: [FileIcon],
  templateUrl: './mention-picker.html',
  styleUrl: './mention-picker.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MentionPicker {
  readonly items = input.required<readonly MentionEntry[]>();
  readonly totalMatches = input<number>(0);
  readonly query = input<string>('');
  readonly activeIndex = input<number>(0);
  readonly loading = input<boolean>(false);
  readonly truncated = input<boolean>(false);

  readonly activeIndexChange = output<number>();
  readonly selectItem = output<MentionEntry>();
  readonly drillItem = output<MentionEntry>();
  readonly quoteItem = output<MentionEntry>();
  readonly reload = output<void>();

  private readonly listRef = viewChild<ElementRef<HTMLDivElement>>('listEl');

  constructor() {
    effect(() => {
      const idx = this.activeIndex();
      this.items();
      queueMicrotask(() => this.revealActive(idx));
    });
  }

  protected iconKindFor(entry: MentionEntry): FileIconKind {
    return fileIconKind(entry.path, entry.kind === 'dir');
  }

  protected highlight(text: string): HighlightSegment[] {
    return highlightMentionText(text, this.query());
  }

  private revealActive(index: number): void {
    const container = this.listRef()?.nativeElement;
    if (!container) return;
    const row = container.querySelector<HTMLElement>(
      `[data-mention-index="${index}"]`,
    );
    if (!row) return;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    const rowTop = row.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    if (rowTop < viewTop) {
      container.scrollTop = rowTop;
    } else if (rowBottom > viewBottom) {
      container.scrollTop = rowBottom - container.clientHeight;
    }
  }
}

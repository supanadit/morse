import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  HostListener,
  afterNextRender,
  computed,
  effect,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  PALETTE_PREFIXES,
  groupPaletteItems,
  nextGroupStartIndex,
  parsePaletteQuery,
  togglePalettePrefix,
  type PaletteItem,
} from '../../utils/command-palette';

const PAGE_STEP = 10;

/**
 * Controlled command palette modal (`Ctrl+K`).
 *
 * The shell supplies typed `PaletteItem` entries (each carrying its own `run`
 * action). This component owns only presentation, query filtering, keyboard
 * navigation, and emitting the chosen item or dismiss intent.
 */
@Component({
  selector: 'app-command-palette',
  standalone: true,
  templateUrl: './command-palette.html',
  styleUrl: './command-palette.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CommandPalette {
  readonly items = input.required<readonly PaletteItem[]>();
  readonly initialQuery = input<string>('');

  readonly selectItem = output<PaletteItem>();
  readonly dismiss = output<void>();

  private readonly inputRef =
    viewChild<ElementRef<HTMLInputElement>>('searchInput');
  private readonly listRef = viewChild<ElementRef<HTMLElement>>('listEl');

  protected readonly prefixes = PALETTE_PREFIXES;
  protected readonly query = signal('');
  protected readonly activeIndex = signal(0);

  protected readonly parsedQuery = computed(() => parsePaletteQuery(this.query()));
  protected readonly groups = computed(() =>
    groupPaletteItems(this.items(), this.query()),
  );
  protected readonly rows = computed<readonly PaletteItem[]>(() =>
    this.groups().flatMap((group) => group.items),
  );
  protected readonly activeItem = computed<PaletteItem | undefined>(
    () => this.rows()[this.activeIndex()],
  );
  protected readonly activeItemId = computed(() => {
    const item = this.activeItem();
    return item ? this.optionDomId(item.id) : null;
  });

  protected readonly emptyMessage = computed(() => {
    if (this.parsedQuery().kind) {
      return 'Nothing in this section matches. Clear the leading prefix to search everything.';
    }
    return 'No matching commands, sessions, or controls.';
  });

  constructor() {
    effect(
      () => {
        const seed = this.initialQuery();
        this.query.set(seed);
        this.activeIndex.set(0);
      },
      { allowSignalWrites: true },
    );

    effect(
      () => {
        const max = Math.max(0, this.rows().length - 1);
        if (this.activeIndex() > max) {
          this.activeIndex.set(max);
        }
      },
      { allowSignalWrites: true },
    );

    effect(() => {
      this.activeIndex();
      this.groups();
      queueMicrotask(() => this.revealActiveRow());
    });

    afterNextRender(() => {
      const el = this.inputRef()?.nativeElement;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }

  protected onInput(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
    this.activeIndex.set(0);
  }

  protected applyPrefix(prefix: string): void {
    this.query.update((current) => togglePalettePrefix(current, prefix));
    this.activeIndex.set(0);
    const el = this.inputRef()?.nativeElement;
    if (el) {
      el.focus();
      queueMicrotask(() => {
        const end = el.value.length;
        el.setSelectionRange(end, end);
      });
    }
  }

  protected clearQuery(): void {
    this.query.set('');
    this.activeIndex.set(0);
    this.inputRef()?.nativeElement.focus();
  }

  protected onRowHover(item: PaletteItem): void {
    const idx = this.rows().findIndex((row) => row.id === item.id);
    if (idx >= 0) {
      this.activeIndex.set(idx);
    }
  }

  protected pick(item: PaletteItem): void {
    this.selectItem.emit(item);
  }

  protected close(): void {
    this.dismiss.emit();
  }

  protected optionDomId(id: string): string {
    return `palette-opt-${id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  }

  @HostListener('document:keydown', ['$event'])
  protected onDocumentKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented) {
      return;
    }
    const rows = this.rows();
    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        this.close();
        return;
      case 'ArrowDown':
        if (rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) => Math.min(i + 1, rows.length - 1));
        return;
      case 'ArrowUp':
        if (rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) => Math.max(0, i - 1));
        return;
      case 'Home':
        if (rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.set(0);
        return;
      case 'End':
        if (rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.set(rows.length - 1);
        return;
      case 'PageDown':
        if (rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) => Math.min(i + PAGE_STEP, rows.length - 1));
        return;
      case 'PageUp':
        if (rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) => Math.max(0, i - PAGE_STEP));
        return;
      case 'Tab':
        if (this.groups().length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) =>
          nextGroupStartIndex(this.groups(), i, event.shiftKey ? -1 : 1),
        );
        return;
      case 'Enter': {
        if (event.isComposing) {
          return;
        }
        const chosen = rows[this.activeIndex()];
        if (chosen) {
          event.preventDefault();
          this.pick(chosen);
        }
        return;
      }
      default:
        return;
    }
  }

  private revealActiveRow(): void {
    const container = this.listRef()?.nativeElement;
    const active = this.activeItem();
    if (!container || !active) {
      return;
    }
    const row = container.querySelector<HTMLElement>(
      `#${this.optionDomId(active.id)}`,
    );
    if (!row) {
      return;
    }
    const view = container.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < view.top) {
      container.scrollTop -= view.top - rect.top;
    } else if (rect.bottom > view.bottom) {
      container.scrollTop += rect.bottom - view.bottom;
    }
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

export interface DropdownOption {
  id: string;
  label: string;
  group?: string;
  description?: string;
  badge?: string;
  tags?: string[];
  meta?: string;
  disabled?: boolean;
}

export interface DropdownGroup {
  label: string | null;
  items: DropdownOption[];
}

@Component({
  selector: 'app-ui-dropdown',
  standalone: true,
  templateUrl: './ui-dropdown.html',
  styleUrl: './ui-dropdown.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:mousedown)': 'onDocumentMousedown($event)',
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class UiDropdown {
  private readonly host = inject(ElementRef<HTMLElement>);

  readonly options = input.required<DropdownOption[]>();
  readonly value = input<string | null | undefined>(undefined);
  readonly placeholder = input<string>('Select');
  readonly searchPlaceholder = input<string>('Search...');
  readonly prefix = input<string | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly searchable = input<boolean>(false);

  readonly valueChange = output<string>();

  protected readonly open = signal(false);
  protected readonly filter = signal('');

  protected readonly selectedOption = computed(() => {
    const current = this.value();
    return this.options().find((o) => o.id === current);
  });

  protected readonly showSearch = computed(
    () => this.searchable() || this.options().length > 8,
  );

  protected readonly hasRichMeta = computed(() =>
    this.options().some(
      (o) => Boolean(o.group) || Boolean(o.meta) || (o.tags?.length ?? 0) > 0,
    ),
  );

  protected readonly filteredOptions = computed(() => {
    const q = this.filter().trim().toLowerCase();
    const list = this.options();
    if (!q) {
      return list;
    }
    return list.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        o.id.toLowerCase().includes(q) ||
        (o.group?.toLowerCase().includes(q) ?? false),
    );
  });

  protected readonly groupedOptions = computed<DropdownGroup[]>(() => {
    const items = this.filteredOptions();
    const hasGroups = items.some((o) => Boolean(o.group));
    if (!hasGroups) {
      return items.length > 0 ? [{ label: null, items }] : [];
    }

    const order: string[] = [];
    const buckets = new Map<string, DropdownOption[]>();
    for (const item of items) {
      const key = item.group ?? '';
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
        order.push(key);
      }
      bucket.push(item);
    }

    return order.map((key) => ({
      label: key || null,
      items: buckets.get(key)!,
    }));
  });

  protected onDocumentMousedown(event: MouseEvent): void {
    if (
      this.open() &&
      !this.host.nativeElement.contains(event.target as Node)
    ) {
      this.close();
    }
  }

  protected onEscape(): void {
    if (this.open()) {
      this.close();
    }
  }

  openMenu(): void {
    if (this.disabled()) {
      return;
    }
    if (this.open()) {
      this.closeMenu();
      return;
    }
    this.filter.set('');
    this.open.set(true);
  }

  /** Whether the menu is currently open. */
  isOpen(): boolean {
    return this.open();
  }

  /** Closes without emitting a value change. */
  closeMenu(): void {
    this.close();
  }

  protected toggle(): void {
    if (this.disabled()) {
      return;
    }
    if (this.open()) {
      this.close();
    } else {
      this.filter.set('');
      this.open.set(true);
    }
  }

  protected select(option: DropdownOption): void {
    if (option.disabled) {
      return;
    }
    this.valueChange.emit(option.id);
    this.close();
  }

  protected onFilterInput(event: Event): void {
    this.filter.set((event.target as HTMLInputElement).value);
  }

  protected hasTag(option: DropdownOption | undefined, tag: string): boolean {
    if (!option?.tags?.length) return false;
    return option.tags.some((t) => t.toLowerCase() === tag);
  }

  private close(): void {
    this.open.set(false);
    this.filter.set('');
  }
}

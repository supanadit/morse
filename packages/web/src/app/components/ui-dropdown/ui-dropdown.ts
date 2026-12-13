import {
  Component,
  ElementRef,
  HostListener,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

export interface DropdownOption {
  id: string;
  label: string;
  description?: string;
  badge?: string;
  disabled?: boolean;
}

@Component({
  selector: 'app-ui-dropdown',
  standalone: true,
  templateUrl: './ui-dropdown.html',
  styleUrl: './ui-dropdown.css',
})
export class UiDropdown {
  private readonly host = inject(ElementRef<HTMLElement>);

  readonly options = input.required<DropdownOption[]>();
  readonly value = input<string | null | undefined>(undefined);
  readonly placeholder = input<string>('Select');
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

  protected readonly filteredOptions = computed(() => {
    const q = this.filter().trim().toLowerCase();
    const list = this.options();
    if (!q) {
      return list;
    }
    return list.filter(
      (o) =>
        o.label.toLowerCase().includes(q) || o.id.toLowerCase().includes(q),
    );
  });

  @HostListener('document:mousedown', ['$event'])
  protected onDocumentMousedown(event: MouseEvent): void {
    if (
      this.open() &&
      !this.host.nativeElement.contains(event.target as Node)
    ) {
      this.close();
    }
  }

  @HostListener('document:keydown.escape')
  protected onEscape(): void {
    if (this.open()) {
      this.close();
    }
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

  private close(): void {
    this.open.set(false);
    this.filter.set('');
  }
}

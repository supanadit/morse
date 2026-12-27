import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
  signal,
} from '@angular/core';
import type { DropdownOption } from '@shared/ui/ui-dropdown/ui-dropdown.models';

@Component({
  selector: 'app-composer-controls-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './composer-controls-sheet.html',
  styleUrl: './composer-controls-sheet.css',
  host: {
    '(window:pointermove)': 'onSheetDragMove($event)',
    '(window:pointerup)': 'onSheetDragEnd($event)',
    '(window:pointercancel)': 'onSheetDragCancel($event)',
    '(document:keydown.escape)': 'onSheetEscape($event)',
  },
})
export class ComposerControlsSheet {
  readonly engineOptions = input<DropdownOption[]>([]);
  readonly modelOptions = input<DropdownOption[]>([]);
  readonly modeOptions = input<DropdownOption[]>([]);
  readonly thinkingOptions = input<DropdownOption[]>([]);

  readonly selectedEngineId = input<string | null>(null);
  readonly selectedEngineLabel = input<string | null>(null);
  readonly selectedModel = input<string>('default');
  readonly selectedMode = input<string | undefined>(undefined);
  readonly selectedThinking = input<string | undefined>(undefined);

  readonly loadingEngines = input<boolean>(false);
  readonly loadingModels = input<boolean>(false);
  readonly isFreshSession = input<boolean>(true);
  readonly disabled = input<boolean>(false);
  readonly streaming = input<boolean>(false);

  readonly engineChange = output<string>();
  readonly modelChange = output<string>();
  readonly modeChange = output<string>();
  readonly thinkingChange = output<string>();
  readonly dismiss = output<void>();

  protected readonly modelFilter = signal('');
  protected readonly sheetHeight = signal<number | null>(null);
  protected readonly sheetTranslateY = signal(0);
  protected readonly sheetDragging = signal(false);

  private dragPointerId: number | null = null;
  private dragStartY = 0;
  private dragStartHeight = 0;
  private dragLastY = 0;
  private dragLastTime = 0;
  private dragVelocityY = 0;

  /** Available engines first, unavailable last. */
  protected readonly orderedEngineOptions = computed<DropdownOption[]>(() => {
    const list = this.engineOptions();
    return [
      ...list.filter((e) => !e.disabled),
      ...list.filter((e) => e.disabled),
    ];
  });

  protected readonly filteredModels = computed<DropdownOption[]>(() => {
    const q = this.modelFilter().trim().toLowerCase();
    const list = this.modelOptions();
    if (!q) return list;
    return list.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        o.id.toLowerCase().includes(q) ||
        (o.group?.toLowerCase().includes(q) ?? false),
    );
  });

  protected readonly groupedModels = computed(() => {
    const items = this.filteredModels();
    const hasGroups = items.some((o) => Boolean(o.group));
    if (!hasGroups) {
      return items.length > 0 ? [{ label: null as string | null, items }] : [];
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
      label: (key || null) as string | null,
      items: buckets.get(key)!,
    }));
  });

  protected onModelFilterInput(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    this.modelFilter.set(target?.value ?? '');
  }

  protected selectModel(option: DropdownOption): void {
    if (option.disabled) return;
    this.modelChange.emit(option.id);
    this.close();
  }

  protected close(): void {
    this.resetDrag();
    this.dismiss.emit();
  }

  protected onSheetDragStart(event: PointerEvent): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) return;

    const currentTarget = event.currentTarget as HTMLElement | null;
    const sheetEl = currentTarget?.closest(
      '.controls-sheet',
    ) as HTMLElement | null;
    const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
    const measured = sheetEl?.getBoundingClientRect().height ?? 0;
    const startHeight =
      measured > 0
        ? measured
        : (this.sheetHeight() ?? Math.min(Math.round(vh * 0.72), 600));

    event.preventDefault();
    const now =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.sheetDragging.set(true);
    this.dragPointerId = event.pointerId;
    this.dragStartY = event.clientY;
    this.dragStartHeight = startHeight;
    this.dragLastY = event.clientY;
    this.dragLastTime = now;
    this.dragVelocityY = 0;

    if (currentTarget && typeof currentTarget.setPointerCapture === 'function') {
      try {
        currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore browsers/tests that reject synthetic pointer IDs
      }
    }
  }

  protected onSheetDragMove(event: PointerEvent): void {
    if (!this.sheetDragging()) return;
    if (this.dragPointerId !== null && event.pointerId !== this.dragPointerId) {
      return;
    }

    const now =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = now - this.dragLastTime;
    if (dt > 0) {
      this.dragVelocityY = (event.clientY - this.dragLastY) / dt;
    }
    this.dragLastY = event.clientY;
    this.dragLastTime = now;

    const deltaY = event.clientY - this.dragStartY;
    const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
    const minHeight = Math.round(Math.min(300, vh * 0.42));
    const maxHeight = Math.round(vh * 0.94);
    const rawHeight = this.dragStartHeight - deltaY;

    if (rawHeight >= minHeight) {
      this.sheetHeight.set(Math.min(maxHeight, Math.round(rawHeight)));
      this.sheetTranslateY.set(0);
    } else {
      this.sheetHeight.set(minHeight);
      this.sheetTranslateY.set(Math.round(minHeight - rawHeight));
    }
  }

  protected onSheetDragEnd(event: PointerEvent): void {
    if (!this.sheetDragging()) return;
    if (this.dragPointerId !== null && event.pointerId !== this.dragPointerId) {
      return;
    }

    const deltaY = event.clientY - this.dragStartY;
    const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
    const minHeight = Math.round(Math.min(300, vh * 0.42));
    const fastFlickDown = this.dragVelocityY > 0.6 && deltaY > 40;
    const draggedPastClose =
      this.sheetTranslateY() > Math.min(100, minHeight * 0.35) ||
      deltaY > Math.min(200, this.dragStartHeight * 0.4);

    this.sheetDragging.set(false);
    this.dragPointerId = null;

    if (fastFlickDown || draggedPastClose) {
      this.close();
    } else {
      this.sheetTranslateY.set(0);
    }
  }

  protected onSheetDragCancel(event: PointerEvent): void {
    if (!this.sheetDragging()) return;
    if (this.dragPointerId !== null && event.pointerId !== this.dragPointerId) {
      return;
    }
    this.sheetDragging.set(false);
    this.dragPointerId = null;
    this.sheetTranslateY.set(0);
  }

  protected onSheetEscape(event: Event): void {
    event.stopPropagation();
    this.close();
  }

  private resetDrag(): void {
    this.sheetHeight.set(null);
    this.sheetTranslateY.set(0);
    this.sheetDragging.set(false);
    this.dragPointerId = null;
    this.dragVelocityY = 0;
  }
}

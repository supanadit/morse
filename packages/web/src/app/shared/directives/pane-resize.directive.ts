import {
  DestroyRef,
  Directive,
  inject,
  input,
  output,
} from '@angular/core';

export interface PaneResizeDelta {
  readonly clientX: number;
  readonly clientY: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly event: PointerEvent;
}

/**
 * Reusable pointer-drag resize handle directive.
 * Attaches window pointermove/pointerup/pointercancel listeners only while a
 * drag is active, cleans them up on end/cancel/destroy, and emits reset on dblclick.
 */
@Directive({
  selector: '[appPaneResize]',
  host: {
    '(pointerdown)': 'onPointerDown($event)',
    '(dblclick)': 'onDoubleClick()',
  },
})
export class PaneResizeDirective {
  private readonly destroyRef = inject(DestroyRef);

  readonly resizeDisabled = input<boolean>(false);
  readonly resizeButton = input<number | null>(null);

  readonly resizeStart = output<PointerEvent>();
  readonly resizeDelta = output<PaneResizeDelta>();
  readonly resizeEnd = output<void>();
  readonly resizeReset = output<void>();

  private active = false;
  private startX = 0;
  private startY = 0;
  private cleanupListeners: (() => void) | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => this.stopListeners());
  }

  protected onPointerDown(event: PointerEvent): void {
    if (this.resizeDisabled()) {
      return;
    }
    const requiredButton = this.resizeButton();
    if (requiredButton !== null && event.button !== requiredButton) {
      return;
    }
    event.preventDefault();
    this.stopListeners();
    this.active = true;
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.resizeStart.emit(event);

    const onMove = (moveEvent: PointerEvent) => {
      if (!this.active) return;
      this.resizeDelta.emit({
        clientX: moveEvent.clientX,
        clientY: moveEvent.clientY,
        deltaX: moveEvent.clientX - this.startX,
        deltaY: moveEvent.clientY - this.startY,
        event: moveEvent,
      });
    };
    const onEnd = () => {
      if (!this.active) return;
      this.stopListeners();
      this.resizeEnd.emit();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    this.cleanupListeners = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }

  protected onDoubleClick(): void {
    if (this.resizeDisabled()) {
      return;
    }
    this.resizeReset.emit();
  }

  private stopListeners(): void {
    this.active = false;
    if (this.cleanupListeners) {
      this.cleanupListeners();
      this.cleanupListeners = null;
    }
  }
}

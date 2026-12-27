import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  computed,
  effect,
  input,
  signal,
  viewChild,
} from '@angular/core';

export type ImageBackdrop = 'checker' | 'dark' | 'light';
export type ImageZoomMode = 'fit' | 'custom';

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16] as const;
const MIN_ZOOM = ZOOM_STEPS[0];
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];

/**
 * Interactive image viewer for workspace file tabs (raster images and SVGs).
 * Supports fit-to-viewport, stepped zoom, crisp pixelation for zoomed raster
 * assets, drag-to-pan, and checker/dark/light transparency backdrops.
 */
@Component({
  selector: 'app-image-preview',
  templateUrl: './image-preview.html',
  styleUrl: './image-preview.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ImagePreview {
  readonly src = input.required<string>();
  readonly name = input.required<string>();
  readonly svg = input<boolean>(false);

  private readonly viewportRef = viewChild<ElementRef<HTMLElement>>('viewport');
  private readonly imgRef = viewChild<ElementRef<HTMLImageElement>>('imgEl');

  protected readonly loading = signal(true);
  protected readonly failed = signal(false);
  protected readonly dimensions = signal<ImageDimensions | null>(null);
  protected readonly zoomMode = signal<ImageZoomMode>('fit');
  protected readonly zoom = signal(1);
  protected readonly backdrop = signal<ImageBackdrop>('checker');
  protected readonly panning = signal(false);

  private dragState: {
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null = null;

  protected readonly dimensionsLabel = computed(() => {
    const dim = this.dimensions();
    return dim ? `${dim.width} × ${dim.height} px` : '';
  });

  protected readonly zoomLabel = computed(() =>
    this.zoomMode() === 'fit' ? 'Fit' : `${Math.round(this.zoom() * 100)}%`,
  );

  protected readonly pixelated = computed(
    () => !this.svg() && this.zoomMode() === 'custom' && this.zoom() >= 2,
  );

  protected readonly customWidthPx = computed<number | null>(() => {
    if (this.zoomMode() !== 'custom') return null;
    const dim = this.dimensions();
    const base = dim ? dim.width : 300;
    return Math.max(1, Math.round(base * this.zoom()));
  });

  protected readonly customHeightPx = computed<number | null>(() => {
    if (this.zoomMode() !== 'custom') return null;
    const dim = this.dimensions();
    if (!dim) return null;
    return Math.max(1, Math.round(dim.height * this.zoom()));
  });

  protected readonly canZoomIn = computed(
    () => !this.failed() && (this.zoomMode() === 'fit' || this.zoom() < MAX_ZOOM),
  );

  protected readonly canZoomOut = computed(
    () => !this.failed() && (this.zoomMode() === 'fit' || this.zoom() > MIN_ZOOM),
  );

  constructor() {
    effect(() => {
      this.src();
      this.loading.set(true);
      this.failed.set(false);
      this.dimensions.set(null);
      this.zoomMode.set('fit');
      this.zoom.set(1);
      this.panning.set(false);
      this.dragState = null;
    });
  }

  protected onImageLoad(event: Event): void {
    const img = event.target as HTMLImageElement | null;
    const width = img?.naturalWidth ?? 0;
    const height = img?.naturalHeight ?? 0;
    this.dimensions.set(width > 0 && height > 0 ? { width, height } : null);
    this.loading.set(false);
    this.failed.set(false);
  }

  protected onImageError(): void {
    this.loading.set(false);
    this.failed.set(true);
    this.dimensions.set(null);
  }

  protected setBackdrop(next: ImageBackdrop): void {
    this.backdrop.set(next);
  }

  protected setFit(): void {
    this.zoomMode.set('fit');
    this.zoom.set(1);
  }

  protected setActualSize(): void {
    this.zoomMode.set('custom');
    this.zoom.set(1);
  }

  protected zoomIn(): void {
    const current = this.effectiveZoom();
    const next = ZOOM_STEPS.find((step) => step > current + 0.001) ?? MAX_ZOOM;
    this.zoomMode.set('custom');
    this.zoom.set(next);
  }

  protected zoomOut(): void {
    const current = this.effectiveZoom();
    let next: number = MIN_ZOOM;
    for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
      if (ZOOM_STEPS[i]! < current - 0.001) {
        next = ZOOM_STEPS[i]!;
        break;
      }
    }
    this.zoomMode.set('custom');
    this.zoom.set(next);
  }

  protected onImageDoubleClick(): void {
    if (this.failed()) return;
    if (this.zoomMode() === 'fit') {
      const rendered = this.effectiveZoom();
      this.zoomMode.set('custom');
      // If the image already fits at 100%, zoom in to 200% for quick inspection.
      this.zoom.set(rendered >= 0.99 ? 2 : 1);
      return;
    }
    this.setFit();
  }

  protected onWheel(event: WheelEvent): void {
    if (this.failed()) return;
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    if (event.deltaY < 0) {
      this.zoomIn();
    } else if (event.deltaY > 0) {
      this.zoomOut();
    }
  }

  protected onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || this.failed()) return;
    const viewport = this.viewportRef()?.nativeElement;
    if (!viewport) return;
    const overflows =
      viewport.scrollWidth > viewport.clientWidth + 1 ||
      viewport.scrollHeight > viewport.clientHeight + 1;
    if (!overflows) return;

    this.dragState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
    };
    this.panning.set(true);
    viewport.setPointerCapture?.(event.pointerId);
  }

  protected onPointerMove(event: PointerEvent): void {
    const drag = this.dragState;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const viewport = this.viewportRef()?.nativeElement;
    if (!viewport) return;
    viewport.scrollLeft = drag.scrollLeft - (event.clientX - drag.startX);
    viewport.scrollTop = drag.scrollTop - (event.clientY - drag.startY);
  }

  protected onPointerUp(event: PointerEvent): void {
    const drag = this.dragState;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const viewport = this.viewportRef()?.nativeElement;
    if (viewport?.hasPointerCapture?.(event.pointerId)) {
      viewport.releasePointerCapture(event.pointerId);
    }
    this.dragState = null;
    this.panning.set(false);
  }

  private effectiveZoom(): number {
    if (this.zoomMode() === 'custom') {
      return this.zoom();
    }
    const img = this.imgRef()?.nativeElement;
    const dim = this.dimensions();
    if (img && dim && dim.width > 0 && img.clientWidth > 0) {
      return img.clientWidth / dim.width;
    }
    return 1;
  }
}

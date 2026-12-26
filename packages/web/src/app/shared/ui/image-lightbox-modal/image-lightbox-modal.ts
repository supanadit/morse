import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

export interface ImagePreviewItem {
  readonly src: string;
  readonly name: string;
}

@Component({
  selector: 'app-image-lightbox-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="image-lightbox"
      role="dialog"
      aria-modal="true"
      [attr.aria-label]="'Preview ' + image().name"
      (click)="dismiss.emit()"
    >
      <div class="lightbox-card" (click)="$event.stopPropagation()">
        <div class="lightbox-header">
          <span class="lightbox-title">{{ image().name }}</span>
          <button
            type="button"
            class="lightbox-close"
            aria-label="Close preview"
            (click)="dismiss.emit()"
          >
            ×
          </button>
        </div>
        <img [src]="image().src" [alt]="image().name" class="lightbox-img" />
      </div>
    </div>
  `,
  styles: `
    .lightbox-img {
      display: block;
      max-width: 100%;
      max-height: calc(90vh - 44px);
      object-fit: contain;
      background: #0d0f12;
    }
  `,
})
export class ImageLightboxModal {
  readonly image = input.required<ImagePreviewItem>();
  readonly dismiss = output<void>();
}

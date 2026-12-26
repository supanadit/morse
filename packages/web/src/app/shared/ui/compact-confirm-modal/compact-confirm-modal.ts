import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

export interface CompactConfirmRequest {
  readonly instructions?: string;
  readonly engineName: string;
  readonly method: 'acp' | 'native' | 'relay';
  readonly methodLabel: string;
}

@Component({
  selector: 'app-compact-confirm-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="Compact context"
      (click)="dismiss.emit()"
    >
      <div class="lightbox-card modal-card" (click)="$event.stopPropagation()">
        <div class="lightbox-header">
          <span class="lightbox-title">Compact conversation context?</span>
          <button
            type="button"
            class="lightbox-close"
            aria-label="Close"
            (click)="dismiss.emit()"
          >
            ×
          </button>
        </div>
        <div class="modal-body">
          @if (request().method === 'relay') {
            <p>
              <strong>{{ request().engineName }}</strong> does not expose in-place
              compaction, so Morse will summarize this conversation and continue
              in a fresh context window on <strong>{{ request().engineName }}</strong>
              within the same transcript.
            </p>
          } @else {
            <p>
              This will ask <strong>{{ request().engineName }}</strong> to summarize
              earlier messages in this session to free up context window space.
            </p>
          }
          <p class="modal-note">Method: {{ request().methodLabel }}</p>
          @if (request().instructions) {
            <p class="modal-note">Instructions: “{{ request().instructions }}”</p>
          }
        </div>
        <div class="modal-actions">
          <button type="button" class="modal-btn" (click)="dismiss.emit()">
            Cancel
          </button>
          <button
            type="button"
            class="modal-btn primary"
            (click)="confirm.emit()"
          >
            Compact
          </button>
        </div>
      </div>
    </div>
  `,
})
export class CompactConfirmModal {
  readonly request = input.required<CompactConfirmRequest>();
  readonly confirm = output<void>();
  readonly dismiss = output<void>();
}

import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import type { ShortcutGroup, ShortcutId } from '@core/shortcuts/shortcuts.catalog';

export interface ShortcutHelpRow {
  readonly id: ShortcutId;
  readonly label: string;
  readonly detail: string;
  readonly keys: string;
  readonly available: boolean | undefined;
}

export interface ShortcutHelpGroup {
  readonly name: ShortcutGroup;
  readonly rows: readonly ShortcutHelpRow[];
}

@Component({
  selector: 'app-shortcuts-help-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
      (click)="dismiss.emit()"
    >
      <div class="lightbox-card modal-card" (click)="$event.stopPropagation()">
        <div class="lightbox-header">
          <span class="lightbox-title">Keyboard shortcuts</span>
          <button
            type="button"
            class="lightbox-close"
            aria-label="Close"
            (click)="dismiss.emit()"
          >
            ×
          </button>
        </div>
        <div class="modal-body keys-grid">
          @for (group of groups(); track group.name) {
            <div class="keys-group">
              <span class="keys-group-title">{{ group.name }}</span>
              @for (row of group.rows; track row.id) {
                <div
                  class="key-row"
                  [class.key-unavailable]="row.available === false"
                  [title]="row.detail"
                >
                  <span class="key-label">{{ row.label }}</span>
                  <kbd>{{ row.keys }}</kbd>
                </div>
              }
            </div>
          }
          <div class="keys-foot">Esc closes ·</div>
        </div>
      </div>
    </div>
  `,
  styles: `
    .keys-grid {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .key-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .key-row kbd {
      padding: 2px 6px;
      border-radius: 4px;
      border: 1px solid var(--border-subtle);
      background: var(--surface-main);
      font-family: var(--morse-font-mono);
      font-size: 11px;
    }

    .keys-group {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .keys-group-title {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--text-secondary, #888);
    }

    .key-label {
      flex: 1;
    }

    .key-unavailable .key-label,
    .key-unavailable kbd {
      opacity: 0.45;
    }

    .keys-foot {
      font-size: 11px;
      color: var(--text-secondary, #888);
      padding-top: 4px;
    }
  `,
})
export class ShortcutsHelpModal {
  readonly groups = input.required<readonly ShortcutHelpGroup[]>();
  readonly dismiss = output<void>();
}

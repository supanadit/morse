import {
  ChangeDetectionStrategy,
  Component,
  input,
  signal,
} from '@angular/core';
import type { SafeHtml } from '@angular/platform-browser';

/**
 * Renders the context block Hermes injects after compacting a session (the
 * prior assistant reply plus the compaction summary) as a collapsible divider
 * instead of a regular assistant response.
 */
@Component({
  selector: 'app-hermes-context-block',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="hermes-context">
      <button
        type="button"
        class="ctx-sep"
        [title]="
          expanded()
            ? 'Hide Hermes compaction context'
            : 'Show Hermes compaction context'
        "
        (click)="toggle()"
      >
        <span class="sep-line" aria-hidden="true"></span>
        <span class="sep-label">⚡ Hermes compaction context</span>
        <span class="sep-line" aria-hidden="true"></span>
      </button>
      @if (expanded()) {
        <div class="ctx-body">
          @if (priorContextHtml()) {
            <div class="ctx-section-label">Prior context</div>
            <div class="ctx-section md-content" [innerHTML]="priorContextHtml()"></div>
          }
          @if (summaryHtml()) {
            <div class="ctx-section-label">Compaction summary</div>
            <div class="ctx-section md-content" [innerHTML]="summaryHtml()"></div>
          }
        </div>
      }
    </div>
  `,
  styles: `
    .hermes-context {
      margin: 10px 0;
    }

    .ctx-sep {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 4px 0;
      border: none;
      background: transparent;
      color: var(--text-muted);
      font-size: 11px;
      cursor: pointer;
    }

    .ctx-sep .sep-line {
      flex: 1;
      height: 1px;
      background: var(--border-subtle);
    }

    .ctx-sep .sep-label {
      font-weight: 600;
      color: var(--text-secondary, var(--text-primary));
    }

    .ctx-sep:hover .sep-label {
      color: var(--text-primary);
    }

    .ctx-body {
      margin-top: 8px;
      padding: 10px 14px;
      border-radius: 8px;
      border: 1px solid var(--border-subtle);
      background: var(--surface-main);
      font-size: 12.5px;
    }

    .ctx-section-label {
      margin: 10px 0 4px;
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--text-muted);
    }

    .ctx-section-label:first-child {
      margin-top: 0;
    }

    .ctx-section + .ctx-section-label {
      padding-top: 10px;
      border-top: 1px solid var(--border-subtle);
    }
  `,
})
export class HermesContextBlock {
  readonly priorContextHtml = input<SafeHtml>('');
  readonly summaryHtml = input<SafeHtml>('');

  protected readonly expanded = signal(false);

  protected toggle(): void {
    this.expanded.update((value) => !value);
  }
}

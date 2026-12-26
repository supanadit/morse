import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  signal,
} from '@angular/core';
import type { SafeHtml } from '@angular/platform-browser';
import type { SessionHandoffTier, SessionMessage } from '@morse/protocol';
import { formatCompactTokenCount } from '@shared/utils/command-palette';

@Component({
  selector: 'app-transcript-divider',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let msg = message();
    @if (msg.role === 'compaction') {
      <div class="compaction">
        <button
          type="button"
          class="compaction-sep"
          [title]="
            msg.text
              ? expanded()
                ? 'Hide compaction summary'
                : 'Show compaction summary'
              : 'Context compacted at this point'
          "
          (click)="toggle()"
        >
          <span class="sep-line" aria-hidden="true"></span>
          <span class="sep-label">⚡ Compacted</span>
          @if (msg.tokensBefore) {
            <span class="sep-tokens"
              >~{{ formatCompactTokens(msg.tokensBefore) }} tokens folded</span
            >
          }
          <span class="sep-line" aria-hidden="true"></span>
          @if (timestamp(); as clock) {
            <span class="sep-stamp">{{ clock }}</span>
          }
        </button>
        @if (expanded() && msg.text) {
          <div
            class="compaction-summary md-content"
            [innerHTML]="renderedHtml()"
          ></div>
        }
      </div>
    } @else {
      <div class="compaction handoff-divider">
        <button
          type="button"
          class="compaction-sep handoff-sep"
          [title]="
            msg.text
              ? expanded()
                ? 'Hide handoff summary'
                : 'Show handoff summary'
              : 'Engine switched at this point'
          "
          (click)="toggle()"
        >
          <span class="sep-line" aria-hidden="true"></span>
          <span class="sep-label">
            @if (isSameEngineRelay()) {
              ⚡ Compacted (Fresh relay · {{ toEngineLabel() }})
            } @else {
              ⇄ Switched {{ fromEngineLabel() }} → {{ toEngineLabel() }}
            }
          </span>
          @if (msg.handoff; as h) {
            <span class="sep-tokens">
              {{ formatHandoffTierShort(h.tier) }}
              @if (h.estimatedTokens > 0) {
                · ~{{ formatCompactTokens(h.estimatedTokens) }} tok
              }
            </span>
          }
          <span class="sep-line" aria-hidden="true"></span>
          @if (timestamp(); as clock) {
            <span class="sep-stamp">{{ clock }}</span>
          }
        </button>
        @if (expanded()) {
          <div class="compaction-summary">
            @if (msg.handoff?.fallbackReason; as reason) {
              <div class="handoff-fallback-note">
                Fallback reason: {{ reason }}
              </div>
            }
            @if (msg.text) {
              <div class="md-content" [innerHTML]="renderedHtml()"></div>
            } @else {
              <p class="handoff-empty-note">
                Started fresh without carrying previous context.
              </p>
            }
          </div>
        }
      </div>
    }
  `,
  styles: `
    .compaction {
      margin: 14px 0;
    }

    .compaction-sep {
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

    .compaction-sep .sep-line {
      flex: 1;
      height: 1px;
      background: var(--border-subtle);
    }

    .compaction-sep .sep-label {
      font-weight: 600;
      color: var(--text-secondary, var(--text-primary));
    }

    .compaction-sep:hover .sep-label {
      color: var(--text-primary);
    }

    .compaction-sep .sep-tokens,
    .compaction-sep .sep-stamp {
      font-family: var(--morse-font-mono);
      font-size: 10.5px;
      opacity: 0.75;
    }

    .compaction-summary {
      margin-top: 8px;
      padding: 10px 14px;
      border-radius: 8px;
      border: 1px solid var(--border-subtle);
      background: var(--surface-main);
      font-size: 12.5px;
    }

    .handoff-sep .sep-label {
      font-weight: 600;
      color: var(--text-primary);
    }

    .handoff-fallback-note {
      margin-bottom: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      font-size: 11.5px;
      background: color-mix(in srgb, var(--surface-elevated) 85%, #f59e0b);
      border: 1px solid color-mix(in srgb, var(--border-subtle) 65%, #f59e0b);
      color: var(--text-primary);
    }

    .handoff-empty-note {
      margin: 0;
      font-size: 12px;
      color: var(--text-muted);
    }
  `,
})
export class TranscriptDivider {
  readonly message = input.required<SessionMessage>();
  readonly timestamp = input<string>('');
  readonly fromEngineLabel = input<string>('');
  readonly toEngineLabel = input<string>('');
  readonly renderedHtml = input<SafeHtml>('');

  protected readonly expanded = signal(false);
  protected readonly formatCompactTokens = formatCompactTokenCount;

  protected readonly isSameEngineRelay = computed(() => {
    const h = this.message().handoff;
    return Boolean(h && h.fromEngineId === h.toEngineId);
  });

  protected toggle(): void {
    this.expanded.update((v) => !v);
  }

  protected formatHandoffTierShort(tier: SessionHandoffTier): string {
    switch (tier) {
      case 'existing-compaction':
        return 'Reused compaction';
      case 'handoff-prompt':
        return 'Compacted';
      case 'compaction-plus-digest':
        return 'Compaction + digest';
      case 'transcript-digest':
        return 'Offline digest';
      case 'full-transcript':
        return 'Full transcript';
      case 'none':
        return 'Fresh start';
    }
  }
}

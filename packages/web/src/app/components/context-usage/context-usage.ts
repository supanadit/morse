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
import type { EngineQuota, SessionUsage } from '@morse/protocol';

const RING_RADIUS = 15.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

@Component({
  selector: 'app-context-usage',
  standalone: true,
  templateUrl: './context-usage.html',
  styleUrl: './context-usage.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:pointerdown)': 'onDocumentPointerDown($event)',
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class ContextUsage {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly usage = input<SessionUsage | undefined>(undefined);
  readonly modelLabel = input<string | undefined>(undefined);
  readonly modelContextWindow = input<number | undefined>(undefined);
  readonly modelOutputLimit = input<number | undefined>(undefined);
  readonly sessionTitle = input<string | undefined>(undefined);
  readonly quotaSupported = input<boolean>(false);
  readonly quota = input<EngineQuota | null>(null);
  readonly quotaLoading = input<boolean>(false);
  readonly quotaError = input<string | null>(null);

  readonly openChange = output<boolean>();
  readonly refreshQuota = output<void>();

  protected readonly open = signal(false);
  protected readonly circumference = RING_CIRCUMFERENCE;

  protected readonly contextTokens = computed(
    () => this.usage()?.contextTokens ?? 0,
  );

  protected readonly contextWindow = computed(
    () => this.modelContextWindow() ?? this.usage()?.contextWindow,
  );

  protected readonly ratio = computed(() => {
    const used = this.contextTokens();
    const limit = this.contextWindow();
    if (!used || !limit) return 0;
    return Math.min(1, Math.max(0, used / limit));
  });

  protected readonly percent = computed(() => this.ratio() * 100);

  protected readonly percentLabel = computed(() => {
    const used = this.contextTokens();
    const limit = this.contextWindow();
    if (!used || !limit) return used ? formatCompactTokens(used) : '—';
    const pct = this.percent();
    return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
  });

  protected readonly level = computed<'ok' | 'warn' | 'danger'>(() => {
    const pct = this.percent();
    if (pct >= 90) return 'danger';
    if (pct >= 70) return 'warn';
    return 'ok';
  });

  protected readonly dashOffset = computed(
    () => RING_CIRCUMFERENCE * (1 - this.ratio()),
  );

  protected readonly usedLabel = computed(() =>
    formatCompactTokens(this.contextTokens()),
  );

  protected readonly limitLabel = computed(() => {
    const limit = this.contextWindow();
    return limit ? formatCompactTokens(limit) : '—';
  });

  protected readonly outputLimitLabel = computed(() => {
    const out = this.modelOutputLimit() ?? this.usage()?.outputLimit;
    return out ? formatCompactTokens(out) : '—';
  });

  protected readonly costLabel = computed(() => {
    const cost = this.usage()?.cost;
    if (!cost || cost <= 0) return '—';
    return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
  });

  protected readonly cachedLabel = computed(() =>
    formatOptionalTokens(this.usage()?.cacheReadTokens),
  );

  protected readonly missLabel = computed(() => {
    const u = this.usage();
    const miss = (u?.inputTokens ?? 0) + (u?.cacheWriteTokens ?? 0);
    return miss > 0 ? formatCompactTokens(miss) : '—';
  });

  protected readonly inputLabel = computed(() =>
    formatOptionalTokens(this.usage()?.inputTokens),
  );

  protected readonly outputLabel = computed(() =>
    formatOptionalTokens(this.usage()?.outputTokens),
  );

  protected readonly reasoningLabel = computed(() =>
    formatOptionalTokens(this.usage()?.reasoningTokens),
  );

  protected readonly avgSpeedLabel = computed(() =>
    formatRate(this.usage()?.speed?.avgTokensPerSecond),
  );

  protected readonly peakSpeedLabel = computed(() =>
    formatRate(this.usage()?.speed?.peakTokensPerSecond),
  );

  protected readonly slowestSpeedLabel = computed(() =>
    formatRate(this.usage()?.speed?.slowestTokensPerSecond),
  );

  protected readonly footerLine = computed(() => {
    const u = this.usage();
    if (!u) return 'No usage recorded yet.';
    const parts: string[] = [];
    if (u.inputTokens) parts.push(`↑${formatCompactTokens(u.inputTokens)}`);
    if (u.outputTokens) parts.push(`↓${formatCompactTokens(u.outputTokens)}`);
    if (this.contextTokens() > 0) {
      parts.push(`${this.percentLabel()}/${this.limitLabel()}`);
    }
    return parts.length > 0
      ? parts.join('  ')
      : `${u.totalMessages} messages in session`;
  });

  protected quotaPercent(fraction: number): number {
    return Math.min(100, Math.max(0, fraction * 100));
  }

  protected quotaPercentLabel(fraction: number): string {
    return formatQuotaPercent(fraction);
  }

  protected quotaBarLevel(fraction: number): 'ok' | 'warn' | 'danger' {
    return quotaLevel(fraction);
  }

  protected quotaResetLabel(resetTime: string | undefined, fraction: number): string {
    const countdown = formatResetCountdown(resetTime);
    if (countdown) return countdown;
    return fraction >= 0.999 ? 'Quota available' : '';
  }

  protected onRefreshQuota(): void {
    if (!this.quotaLoading()) {
      this.refreshQuota.emit();
    }
  }

  protected toggle(): void {
    const next = !this.open();
    this.open.set(next);
    this.openChange.emit(next);
  }

  protected close(): void {
    if (this.open()) {
      this.open.set(false);
      this.openChange.emit(false);
    }
  }

  protected onDocumentPointerDown(event: PointerEvent): void {
    if (!this.open()) return;
    const target = event.target;
    if (target instanceof Node && this.host.nativeElement.contains(target)) {
      return;
    }
    this.close();
  }

  protected onEscape(): void {
    if (this.open()) {
      this.open.set(false);
      this.openChange.emit(false);
    }
  }
}

export function formatQuotaPercent(fraction: number): string {
  const pct = Math.min(100, Math.max(0, fraction * 100));
  if (pct >= 99.95) return '100%';
  if (pct <= 0.05 && pct > 0) return '<0.1%';
  return `${pct.toFixed(1).replace(/\.0$/, '')}%`;
}

export function quotaLevel(fraction: number): 'ok' | 'warn' | 'danger' {
  if (fraction < 0.15) return 'danger';
  if (fraction < 0.3) return 'warn';
  return 'ok';
}

export function formatResetCountdown(
  resetTime: string | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (!resetTime) return undefined;
  const targetMs = Date.parse(resetTime);
  if (!Number.isFinite(targetMs)) return undefined;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'Resets soon';
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `Resets in ${days}d ${hours}h`;
  if (hours > 0) return `Resets in ${hours}h ${minutes}m`;
  return `Resets in ${Math.max(1, minutes)}m`;
}

function formatOptionalTokens(value: number | undefined): string {
  if (!value || value <= 0) return '—';
  return formatCompactTokens(value);
}

function formatRate(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return '—';
  }
  return value >= 100 ? `${Math.round(value)}/s` : `${value.toFixed(1)}/s`;
}

function formatCompactTokens(value: number): string {
  if (!value || value <= 0) return '0';
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }
  if (value >= 1_000) {
    return value >= 100_000
      ? `${Math.round(value / 1_000)}k`
      : `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(value));
}

import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { EngineInfo, EngineQuota } from '@morse/protocol';
import {
  formatQuotaPercent,
  formatQuotaUpdatedAgo,
  formatResetClock,
  formatResetCountdown,
  quotaLevel,
  type QuotaLevel,
} from '@shared/utils/quota';

const TICK_INTERVAL_MS = 30_000;

@Component({
  selector: 'app-usage-panel',
  templateUrl: './usage-panel.html',
  styleUrl: './usage-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UsagePanel {
  private readonly destroyRef = inject(DestroyRef);

  readonly engines = input<readonly EngineInfo[]>([]);
  readonly loadingEngines = input<boolean>(false);
  readonly activeEngineId = input<string | null>(null);
  readonly hasActiveSession = input<boolean>(false);
  readonly switchDisabled = input<boolean>(false);
  readonly switchDisabledReason = input<string | null>(null);
  readonly quotas = input<ReadonlyMap<string, EngineQuota>>(new Map());
  readonly loadingById = input<ReadonlySet<string>>(new Set());
  readonly errorById = input<ReadonlyMap<string, string>>(new Map());
  readonly checkedById = input<ReadonlySet<string>>(new Set());

  readonly refreshAll = output<void>();
  readonly refreshEngine = output<string>();
  readonly selectEngine = output<string>();
  readonly closePanel = output<void>();

  protected readonly collapsedIds = signal<ReadonlySet<string>>(new Set());
  protected readonly nowMs = signal(Date.now());

  protected readonly availableEngines = computed(() =>
    this.engines().filter((e) => e.available),
  );

  protected readonly quotaEngines = computed(() =>
    this.availableEngines().filter((e) => e.capabilities?.quota === true),
  );

  protected readonly otherEngines = computed(() =>
    this.availableEngines().filter((e) => e.capabilities?.quota !== true),
  );

  protected readonly anyLoading = computed(() => {
    const loading = this.loadingById();
    return this.quotaEngines().some((e) => loading.has(e.id));
  });

  protected readonly loadedCount = computed(() => {
    const map = this.quotas();
    return this.quotaEngines().filter((e) => map.has(e.id)).length;
  });

  constructor() {
    if (typeof globalThis.setInterval === 'function') {
      const timer = globalThis.setInterval(() => {
        this.nowMs.set(Date.now());
      }, TICK_INTERVAL_MS);
      this.destroyRef.onDestroy(() => {
        globalThis.clearInterval(timer);
      });
    }
  }

  protected isCollapsed(engineId: string): boolean {
    return this.collapsedIds().has(engineId);
  }

  protected toggleCollapsed(engineId: string): void {
    this.collapsedIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(engineId)) {
        next.delete(engineId);
      } else {
        next.add(engineId);
      }
      return next;
    });
  }

  protected isLoading(engineId: string): boolean {
    return this.loadingById().has(engineId);
  }

  protected quotaFor(engineId: string): EngineQuota | undefined {
    return this.quotas().get(engineId);
  }

  protected errorFor(engineId: string): string | undefined {
    return this.errorById().get(engineId);
  }

  protected isChecked(engineId: string): boolean {
    return this.checkedById().has(engineId);
  }

  protected minFractionFor(quota: EngineQuota | undefined): number | null {
    if (!quota) return null;
    let min: number | null = null;
    for (const group of quota.groups) {
      for (const bucket of group.buckets) {
        if (min === null || bucket.remainingFraction < min) {
          min = bucket.remainingFraction;
        }
      }
    }
    return min;
  }

  protected engineStatusLevel(engineId: string): QuotaLevel | 'idle' | 'error' {
    const quota = this.quotaFor(engineId);
    const min = this.minFractionFor(quota);
    if (min !== null) {
      return quotaLevel(min);
    }
    if (this.errorFor(engineId)) {
      return 'error';
    }
    return 'idle';
  }

  protected engineSummaryLabel(engineId: string): string | null {
    const min = this.minFractionFor(this.quotaFor(engineId));
    return min !== null ? formatQuotaPercent(min) : null;
  }

  protected quotaPercent(fraction: number): number {
    return Math.min(100, Math.max(0, fraction * 100));
  }

  protected quotaPercentLabel(fraction: number): string {
    return formatQuotaPercent(fraction);
  }

  protected quotaBarLevel(fraction: number): QuotaLevel {
    return quotaLevel(fraction);
  }

  protected resetCountdownLabel(
    resetTime: string | undefined,
    fraction: number,
  ): string {
    const countdown = formatResetCountdown(resetTime, this.nowMs());
    if (countdown) return countdown;
    return fraction >= 0.999 ? 'Quota available' : '';
  }

  protected resetClockLabel(resetTime: string | undefined): string {
    return formatResetClock(resetTime, this.nowMs()) ?? '';
  }

  protected updatedAgoLabel(fetchedAt: string | undefined): string {
    return formatQuotaUpdatedAgo(fetchedAt, this.nowMs()) ?? '';
  }

  protected switchActionLabel(): string {
    return this.hasActiveSession() ? 'Switch' : 'Use';
  }

  protected switchTooltip(engine: EngineInfo): string {
    if (this.switchDisabled()) {
      return (
        this.switchDisabledReason() || 'Cannot switch engines right now.'
      );
    }
    return this.hasActiveSession()
      ? `Switch current session to ${engine.name}`
      : `Use ${engine.name} for new session`;
  }

  protected onRefreshAll(): void {
    if (!this.anyLoading() && this.quotaEngines().length > 0) {
      this.refreshAll.emit();
    }
  }

  protected onRefreshEngine(engineId: string, event: Event): void {
    event.stopPropagation();
    if (!this.isLoading(engineId)) {
      this.refreshEngine.emit(engineId);
    }
  }

  protected onSelectEngine(engineId: string, event: Event): void {
    event.stopPropagation();
    if (this.switchDisabled() || engineId === this.activeEngineId()) {
      return;
    }
    this.selectEngine.emit(engineId);
  }
}

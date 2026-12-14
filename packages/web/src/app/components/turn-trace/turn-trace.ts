import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  signal,
} from '@angular/core';
import type { SessionTraceStep } from '@morse/protocol';

@Component({
  selector: 'app-turn-trace',
  standalone: true,
  templateUrl: './turn-trace.html',
  styleUrl: './turn-trace.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TurnTrace {
  readonly steps = input<SessionTraceStep[] | undefined>(undefined);
  readonly fallbackThinking = input<string | undefined>(undefined);
  readonly streaming = input<boolean>(false);

  protected readonly userExpanded = signal<boolean | null>(null);
  protected readonly expanded = computed(() => {
    const manual = this.userExpanded();
    if (manual !== null) {
      return manual;
    }
    return this.streaming();
  });
  protected readonly manualStepState = signal<Record<string, boolean>>({});
  protected readonly tick = signal(0);

  protected readonly resolvedSteps = computed<SessionTraceStep[]>(() => {
    const list = this.steps();
    if (list && list.length > 0) {
      return list;
    }
    const thinking = this.fallbackThinking()?.trim();
    if (thinking) {
      return [
        {
          id: 'fallback-thought',
          kind: 'thought',
          title: 'Thinking',
          preview: thinking.replace(/\s+/g, ' ').slice(0, 140),
          content: thinking,
          status: 'completed',
        },
      ];
    }
    return [];
  });

  protected readonly hasRunningTool = computed(() =>
    this.resolvedSteps().some(
      (s) => s.kind === 'tool' && s.status === 'running',
    ),
  );

  private readonly liveAutoOpenIds = computed<ReadonlySet<string>>(() => {
    if (!this.streaming()) {
      return new Set();
    }
    const ids = new Set<string>();
    for (const step of this.resolvedSteps()) {
      if (step.kind === 'thought' && step.status === 'running') {
        ids.add(step.id);
      }
    }
    return ids;
  });

  constructor() {
    effect((onCleanup) => {
      if (!this.streaming() || !this.hasRunningTool()) {
        return;
      }
      const timer = setInterval(() => {
        this.tick.update((n) => n + 1);
      }, 100);
      onCleanup(() => clearInterval(timer));
    });
  }

  protected readonly actionCount = computed(
    () => this.resolvedSteps().filter((s) => s.kind === 'tool').length,
  );

  protected readonly thoughtCount = computed(
    () => this.resolvedSteps().filter((s) => s.kind === 'thought').length,
  );

  protected readonly overallStatus = computed<
    'running' | 'failed' | 'completed'
  >(() => {
    const list = this.resolvedSteps();
    if (
      this.streaming() &&
      list.some((s) => s.status === 'running')
    ) {
      return 'running';
    }
    if (list.some((s) => s.kind === 'tool' && s.status === 'failed')) {
      return 'failed';
    }
    return 'completed';
  });

  protected readonly summaryLabel = computed(() => {
    const actions = this.actionCount();
    const thoughts = this.thoughtCount();
    const parts: string[] = [];
    if (actions > 0) {
      parts.push(`${actions} ${actions === 1 ? 'action' : 'actions'}`);
    }
    if (thoughts > 0) {
      parts.push(`${thoughts} ${thoughts === 1 ? 'thought' : 'thoughts'}`);
    }
    const totalMs = this.totalToolDurationMs();
    const prefix =
      totalMs > 0
        ? this.overallStatus() === 'running'
          ? `Working for ${formatDuration(totalMs)}`
          : `Worked for ${formatDuration(totalMs)}`
        : null;
    if (prefix) {
      return [prefix, ...parts].join(' · ');
    }
    return parts.join(' · ');
  });

  protected toggleGroup(): void {
    this.userExpanded.set(!this.expanded());
  }

  protected isStepOpen(id: string): boolean {
    const manual = this.manualStepState()[id];
    if (manual !== undefined) {
      return manual;
    }
    return this.liveAutoOpenIds().has(id);
  }

  protected toggleStep(id: string): void {
    const nextOpen = !this.isStepOpen(id);
    this.manualStepState.update((prev) => ({
      ...prev,
      [id]: nextOpen,
    }));
  }

  protected stepInput(step: SessionTraceStep): string | undefined {
    return step.input && step.input.trim().length > 0 ? step.input : undefined;
  }

  protected stepOutput(step: SessionTraceStep): string | undefined {
    const raw =
      step.output ?? (step.kind === 'tool' ? step.content : undefined);
    return raw && raw.length > 0 ? raw : undefined;
  }

  protected stepElapsed(step: SessionTraceStep): string {
    if (step.kind !== 'tool') {
      return '';
    }
    if (this.streaming() && step.status === 'running') {
      if (step.startedAt === undefined) {
        return '';
      }
      this.tick();
      const live = Date.now() - step.startedAt;
      return live > 0 ? formatDuration(live) : '';
    }
    return step.durationMs !== undefined && step.durationMs > 0
      ? formatDuration(step.durationMs)
      : '';
  }

  private totalToolDurationMs(): number {
    let sum = 0;
    for (const step of this.resolvedSteps()) {
      if (step.kind !== 'tool') continue;
      if (
        this.streaming() &&
        step.status === 'running' &&
        step.startedAt !== undefined
      ) {
        this.tick();
        sum += Math.max(0, Date.now() - step.startedAt);
      } else if (step.durationMs !== undefined) {
        sum += step.durationMs;
      }
    }
    return sum;
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.max(1, Math.round(ms))}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}
